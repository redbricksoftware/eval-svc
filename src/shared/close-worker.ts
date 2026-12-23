import type { WorkerHost } from '@nestjs/bullmq';

/**
 * Close the BullMQ worker of a processor. There is none, and the getter
 * throws, when the boot failed before StartupReconciler started the workers.
 */
export async function closeWorker(host: WorkerHost): Promise<void> {
  let worker: WorkerHost['worker'];
  try {
    worker = host.worker;
  } catch {
    return;
  }
  await worker.close();
}
