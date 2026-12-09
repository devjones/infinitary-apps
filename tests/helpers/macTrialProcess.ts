import { resumeMacTrial } from "../../src/core/helper/updateTrial";

const dataDir = process.argv[2];
if (!dataDir) throw new Error("A scratch work folder is required.");
resumeMacTrial(dataDir);
