// Builds one probe plan off the main thread (probe-plan.mjs). Errors go back as plain
// fields; the process that started the worker records them.
import { parentPort, workerData } from "node:worker_threads";
import { buildAreaProbePlan } from "./probe-plan.mjs";

const cancelFlag = new Int32Array(workerData.cancelBuffer);
try {
  const plan = buildAreaProbePlan(workerData.request, {
    memoryBudgetBytes: workerData.memoryBudgetBytes,
    shouldCancel: () => Atomics.load(cancelFlag, 0) === 1,
    onProgress: (progress) => parentPort.postMessage({ type: "progress", progress }),
  });
  const buffers = [plan.encodedPoints.buffer];
  if (plan.componentIndices) buffers.push(plan.componentIndices.buffer);
  if (plan.tileCoordinates) buffers.push(plan.tileCoordinates.buffer);
  parentPort.postMessage({ type: "result", plan }, buffers);
} catch (error) {
  parentPort.postMessage({ type: "error", message: String(error?.message ?? error), name: error?.name, stack: error?.stack,
    code: error?.code ?? "AREA_PLANNING_FAILED", resourceEstimate: error?.resourceEstimate });
}
parentPort.close();
