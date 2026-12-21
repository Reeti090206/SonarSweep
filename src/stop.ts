import { loadConfig, loadDotEnv } from "./config.js";
import { requestNightShiftStop } from "./orchestrator/night-shift.js";

loadDotEnv();
const config = loadConfig();
const signalPath = requestNightShiftStop(config.storageDir);
console.log(`Graceful stop requested via ${signalPath}.`);
console.log("The running Night Shift session will finish its active step, save a checkpoint, and generate the Morning Report.");
