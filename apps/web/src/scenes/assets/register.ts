import type Phaser from 'phaser';
import { appearances, characterSheet } from './characters';
import { blueprint, cabinet, chair, coffeeBar, coffeeWallArt, desk, doorway, floorSocket, managerPlatform, plant, screenModes, screens, softLight } from './furniture';
import { beam } from './room';

export function artSources() {
  return {
    characterSheets: Object.fromEntries(appearances.map((variant) => [variant, characterSheet(variant)])),
    bitmaps: {
      chair: chair(), managerChair: chair(true),
      desk: desk(), managerDesk: desk(true), managerPlatform: managerPlatform(),
      ...Object.fromEntries(screenModes.flatMap((mode) => [0, 1].map((frame) => [`screen-${mode}-${frame}`, screens(mode, frame)]))),
      'manager-screens-0': screens('code', 0, true), 'manager-screens-1': screens('terminal', 1, true),
      ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`blueprint-${i}`, blueprint(i)])),
      socket: floorSocket(), plant: plant(311), palm: plant(490, true), broadleaf: plant(172),
      coffee: coffeeBar(), coffeeMenu: coffeeWallArt(true), coffeePrint: coffeeWallArt(false),
      cabinet: cabinet(), entry: doorway(), daylight: beam(false), sunset: beam(true), softLight: softLight(135, 65),
    },
  };
}

export function registerArt(scene: Phaser.Scene) {
  const { characterSheets, bitmaps } = artSources();
  for (const [key, sheet] of Object.entries(characterSheets)) {
    const texture = scene.textures.addCanvas(key, sheet)!;
    scene.textures.addSpriteSheet(key, texture, { frameWidth: 32, frameHeight: 48 });
  }
  for (const [key, canvas] of Object.entries(bitmaps)) scene.textures.addCanvas(key, canvas);
}
