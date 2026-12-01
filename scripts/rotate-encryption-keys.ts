import { PrismaClient } from '@prisma/client';
import {
  RotationTarget,
  TargetReport,
  parseKey,
  rotateTarget,
} from '../src/common/key-rotation';

const prisma = new PrismaClient();

function keysFor(domain: 'CUSTOMER_PII' | 'ADMIN_2FA') {
  const oldKey = parseKey(
    process.env[`OLD_${domain}_ENCRYPTION_KEY`],
    `OLD_${domain}_ENCRYPTION_KEY`,
  );
  const newKey = parseKey(
    process.env[`NEW_${domain}_ENCRYPTION_KEY`],
    `NEW_${domain}_ENCRYPTION_KEY`,
  );
  if (oldKey.equals(newKey)) {
    throw new Error(
      `OLD_${domain}_ENCRYPTION_KEY and NEW_${domain}_ENCRYPTION_KEY must be different.`,
    );
  }
  return { oldKey, newKey };
}

const userColumn = (
  column: 'bvnEncrypted' | 'ninEncrypted',
): RotationTarget => ({
  name: `User.${column}`,
  async fetchBatch(afterId, take) {
    const whereId = afterId ? { id: { gt: afterId } } : {};
    if (column === 'bvnEncrypted') {
      const rows = await prisma.user.findMany({
        where: { bvnEncrypted: { not: null }, ...whereId },
        orderBy: { id: 'asc' },
        take,
        select: { id: true, bvnEncrypted: true },
      });
      return rows.map((row) => ({
        id: row.id,
        value: row.bvnEncrypted as string,
      }));
    }

    const rows = await prisma.user.findMany({
      where: { ninEncrypted: { not: null }, ...whereId },
      orderBy: { id: 'asc' },
      take,
      select: { id: true, ninEncrypted: true },
    });
    return rows.map((row) => ({
      id: row.id,
      value: row.ninEncrypted as string,
    }));
  },
  async replaceIfUnchanged(id, oldValue, newValue) {
    const result =
      column === 'bvnEncrypted'
        ? await prisma.user.updateMany({
            where: { id, bvnEncrypted: oldValue },
            data: { bvnEncrypted: newValue },
          })
        : await prisma.user.updateMany({
            where: { id, ninEncrypted: oldValue },
            data: { ninEncrypted: newValue },
          });
    return result.count === 1;
  },
});

const adminTwoFactor: RotationTarget = {
  name: 'AdminUser.twoFactorSecret',
  async fetchBatch(afterId, take) {
    const rows = await prisma.adminUser.findMany({
      where: {
        twoFactorSecret: { not: null },
        ...(afterId ? { id: { gt: afterId } } : {}),
      },
      orderBy: { id: 'asc' },
      take,
      select: { id: true, twoFactorSecret: true },
    });
    return rows.map((row) => ({
      id: row.id,
      value: row.twoFactorSecret as string,
    }));
  },
  async replaceIfUnchanged(id, oldValue, newValue) {
    const result = await prisma.adminUser.updateMany({
      where: { id, twoFactorSecret: oldValue },
      data: { twoFactorSecret: newValue },
    });
    return result.count === 1;
  },
};

function printReport(report: TargetReport, apply: boolean) {
  console.log(
    `  ${report.name}: scanned ${report.scanned}, ${apply ? 'rotated' : 'would rotate'} ${report.rotated}, already rotated ${report.alreadyRotated}, failed ${report.failed.length}, conflicts ${report.conflicts.length}`,
  );
  if (report.failed.length) {
    console.log(`    failed row ids: ${report.failed.join(', ')}`);
  }
  if (report.conflicts.length) {
    console.log(`    conflict row ids: ${report.conflicts.join(', ')}`);
  }
}

async function main() {
  const apply = process.argv.includes('--apply');
  const pii = keysFor('CUSTOMER_PII');
  const admin = keysFor('ADMIN_2FA');
  const allKeys = [pii.oldKey, pii.newKey, admin.oldKey, admin.newKey];

  for (let i = 0; i < allKeys.length; i++) {
    for (let j = i + 1; j < allKeys.length; j++) {
      if (allKeys[i].equals(allKeys[j])) {
        throw new Error(
          'All old/new customer PII and admin 2FA encryption keys must be distinct.',
        );
      }
    }
  }

  const plan: Array<[RotationTarget, Buffer, Buffer]> = [
    [userColumn('bvnEncrypted'), pii.oldKey, pii.newKey],
    [userColumn('ninEncrypted'), pii.oldKey, pii.newKey],
    [adminTwoFactor, admin.oldKey, admin.newKey],
  ];

  console.log('Running read-only preflight…');
  const preflight: TargetReport[] = [];
  for (const [target, oldKey, newKey] of plan) {
    const report = await rotateTarget(target, oldKey, newKey, {
      apply: false,
    });
    preflight.push(report);
    printReport(report, false);
  }

  const failures = preflight.reduce(
    (total, report) => total + report.failed.length,
    0,
  );
  if (!apply) {
    if (failures) process.exitCode = 1;
    console.log(
      failures
        ? 'Preflight found undecryptable values; investigate before applying.'
        : 'Preflight clean. Re-run with --apply to write.',
    );
    return;
  }

  if (failures) {
    process.exitCode = 1;
    throw new Error(
      `Aborting before writes: ${failures} undecryptable values. Resolve every failure before applying rotation.`,
    );
  }

  console.log(
    'Applying rotation. Confirm application writes are paused for the maintenance window.',
  );
  let applyFailures = 0;
  let applyConflicts = 0;
  for (const [target, oldKey, newKey] of plan) {
    const report = await rotateTarget(target, oldKey, newKey, { apply: true });
    printReport(report, true);
    applyFailures += report.failed.length;
    applyConflicts += report.conflicts.length;
  }

  if (applyFailures || applyConflicts) {
    process.exitCode = 1;
    throw new Error(
      `Rotation incomplete: ${applyFailures} undecryptable values and ${applyConflicts} concurrent-write conflicts. Do not switch application secrets.`,
    );
  }
  console.log(
    'Rotation pass complete. Verify counts and backups before switching application secrets.',
  );
}

main()
  .catch((error) => {
    console.error('Key rotation failed:', error?.message ?? error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
