import { closeDatabaseConnection } from '../config/database.js';
import { deleteExpiredPasswordResetTokens } from '../modules/auth/password-reset.repository.js';

const loopMode = process.argv.includes('--loop') || process.env.WORKER_LOOP === 'true';
const intervalMs = Math.max(Number(process.env.WORKER_INTERVAL_MS ?? '3600000') || 3_600_000, 5_000);
const retentionHours = Math.max(Number(process.env.PASSWORD_RESET_RETENTION_HOURS ?? '24') || 24, 1);

let stopping = false;
let sleepTimer: ReturnType<typeof setTimeout> | undefined;
let wakeSleep: (() => void) | undefined;

function requestStop(signal: string) {
  if (stopping) return;
  stopping = true;
  console.log(`Password reset token cleanup received ${signal}; stopping gracefully.`);
  if (sleepTimer) {
    clearTimeout(sleepTimer);
    sleepTimer = undefined;
  }
  wakeSleep?.();
}

function sleepInterruptible(ms: number) {
  return new Promise<void>((resolve) => {
    if (stopping) {
      resolve();
      return;
    }
    wakeSleep = () => {
      wakeSleep = undefined;
      resolve();
    };
    sleepTimer = setTimeout(() => {
      sleepTimer = undefined;
      wakeSleep = undefined;
      resolve();
    }, ms);
  });
}

process.on('SIGINT', () => requestStop('SIGINT'));
process.on('SIGTERM', () => requestStop('SIGTERM'));

async function runOnce() {
  const deletedCount = await deleteExpiredPasswordResetTokens(retentionHours);
  console.info(JSON.stringify({
    event: 'auth.password_reset.tokens_cleaned',
    deletedCount,
    retentionHours
  }));
}

try {
  do {
    try {
      await runOnce();
    } catch (error) {
      console.error('Password reset token cleanup failed.');
      console.error(error);
      if (!loopMode) {
        process.exitCode = 1;
        break;
      }
    }

    if (loopMode && !stopping) {
      await sleepInterruptible(intervalMs);
    }
  } while (loopMode && !stopping);
} finally {
  await closeDatabaseConnection();
}
