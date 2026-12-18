// Dev helper: runs the fake ComfyUI pod on a fixed port for manual checks.
import { startFakeComfy } from './fake-comfy.js';
const pod = await startFakeComfy({ password: process.env.FAKE_PASSWORD });
console.log(pod.url);
pod.pollsToFinish = 3;
