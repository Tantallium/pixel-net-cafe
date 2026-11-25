import { appearances, portrait } from './characters';
import { artSources } from './register';
import { buildRoom, floorTile } from './room';
import { roomDimensions } from '../iso';

export function exportCafeArt(): Record<string, string> {
  const output: Record<string, string> = {};
  const { characterSheets, bitmaps } = artSources();
  for (const variant of appearances) {
    const group = variant.startsWith('commander_') ? 'commander' : 'workers';
    const key = 'characters/' + group + '/' + variant;
    output[key + '_sheet.png'] = characterSheets[variant].toDataURL();
    output[key + '_portrait.png'] = portrait(variant);
  }
  const { width, height } = roomDimensions(4);
  const room = buildRoom(width, height);
  output['environment/room.png'] = room.base.toDataURL();
  room.windows.forEach((layer, index) => {
    output['environment/windows_' + ['day', 'dusk', 'night'][index] + '.png'] = layer.toDataURL();
  });
  for (let i = 0; i < 9; i++) output['environment/floor_' + i + '.png'] = floorTile(i).toDataURL();
  const environment = ['plant', 'palm', 'broadleaf', 'coffee', 'coffeeMenu', 'coffeePrint', 'cabinet', 'entry', 'daylight', 'sunset', 'softLight'];
  for (const [key, canvas] of Object.entries(bitmaps)) {
    output[(environment.includes(key) ? 'environment/' : 'furniture/') + key + '.png'] = canvas.toDataURL();
  }
  return output;
}
