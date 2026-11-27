import { loadConfig } from '../../src/config.mjs';
import { createProcessManager } from '../../src/process-manager.mjs';

const [configPath, sourceDir, outputParentDir] = process.argv.slice(2);
const config = await loadConfig(configPath, process.env);
const manager = createProcessManager({ config, env: process.env });
const result = await manager.run({ sourceDir, outputParentDir });
process.stdout.write(JSON.stringify(result));
