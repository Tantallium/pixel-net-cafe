import { createServer } from '../../src/app.ts';
import { loadConfig } from '@pixel-net-cafe/config';
const { manager } = await createServer({ config: { ...loadConfig({ PIXEL_NET_CAFE_CODEX_WATCH_MODE: 'disabled' }), ...JSON.parse(process.argv[2]), dbPath:':memory:', quotaMode: 'disabled' } });
const task = manager.create({title:'hang',description:'fixture',mode:'change',priority:1});
process.send(task);
process.on('message', () => process.exit(0));
