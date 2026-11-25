import Phaser from 'phaser';
import type { AgentEvent, AgentStatus } from '@pixel-net-cafe/shared';
import { isCommanderGoalComplete, type DispatchPulse, type useConnectionStore, useEntityStore } from '../stores/domain';
import { useUiStore, type Target } from '../stores/ui';
import { hexColor, mix, mixColor } from '../themes/time';
import { registerArt } from './assets/register';
import { buildRoom, type roomWindows } from './assets/room';
import { gestures } from './assets/characters';
import { depth, managerPosition, project, roomDimensions, seatPosition, type Iso } from './iso';
import { SeatController } from './SeatController';
import { bindScene } from './SceneSyncBridge';

type Entities = ReturnType<typeof useEntityStore.getState>;
type Ui = ReturnType<typeof useUiStore.getState>;
const pt = (x: number, y: number) => new Phaser.Math.Vector2(x, y);
const boss = project(managerPosition);
const font = 'Microsoft YaHei, sans-serif';

export class CafeScene extends Phaser.Scene {
  private seats = new Map<number, SeatController>();
  private scenery: Phaser.GameObjects.Image[] = [];
  private walls: Phaser.GameObjects.Image[] = [];
  private body!: Phaser.GameObjects.Sprite;
  private managerPanels!: Phaser.GameObjects.Image;
  private daybeam!: Phaser.GameObjects.Image;
  private duskbeam!: Phaser.GameObjects.Image;
  private neon!: Phaser.GameObjects.Text;
  private neonGlow!: Phaser.GameObjects.Image;
  private neonFrame!: Phaser.GameObjects.Graphics;
  private queueFrame!: Phaser.GameObjects.Graphics;
  private managerLights!: Phaser.GameObjects.Image[];
  private goalGlow!: Phaser.GameObjects.Image;
  private board!: Phaser.GameObjects.Graphics;
  private goal!: Phaser.GameObjects.Text;
  private score!: Phaser.GameObjects.Text;
  private queue!: Phaser.GameObjects.Text;
  private fx!: Phaser.GameObjects.Graphics;
  private lamps!: Phaser.GameObjects.Graphics;
  private focusAll = false;
  private selection!: Phaser.GameObjects.Graphics;
  private rain!: Phaser.GameObjects.Graphics;
  private panes: ReturnType<typeof roomWindows> = [];
  private goalProgress = 0;
  private goalComplete = false;
  private dispatches: { start: number; iso: Iso }[] = [];
  private pointedUntil = 0;
  private ui!: Ui;
  private lightTime = -1;
  private bindings = new Map<string, number>();
  private capacity = 0;
  private room = { x: -330, y: -150, w: 660, h: 480 };
  private position = { x: 0, y: 75, zoom: 1 };
  private move?: { x: number; y: number; zoom: number; start: number; length: number };
  private dragStart?: { x: number; y: number };
  private moved = false;
  private net = 'offline';
  private commanderStatus: AgentStatus = 'idle';
  private quotas: Entities['providerQuotas'] = null;
  private roomRevision = 0;
  private focusZoom = 1;
  private pauseAt = 0;
  private sizeObserver?: ResizeObserver;

  get stamp() { return performance.now(); }

  create() {
    registerArt(this);
    this.cameras.main.roundPixels = true;
    this.cameras.main.centerOn(0, 74);
    const mgr = (layer: number) => depth(managerPosition, layer);
    this.prop(.95, 8.05, 'broadleaf', 71);
    this.prop(.58, 5.96, 'palm', 78);
    this.prop(1.03, 2.95, 'plant', 73);
    this.prop(4.3, 1.36, 'palm', 70);
    this.prop(5.72, 1.48, 'coffee', 103);
    this.prop(9.32, .8, 'cabinet', 77);
    const cabinet = project({ x: 9.32, y: .8 });
    this.add.zone(cabinet.x, cabinet.y - 36, 42, 68).setDepth(depth({ x: 9.32, y: .8 }, 95))
      .setInteractive({ useHandCursor: true }).on('pointerup', () => {
        if (!this.moved) useUiStore.getState().toggleQuota(true);
      });
    this.prop(8.35, 2.13, 'broadleaf', 76);
    this.prop(10.57, 7.65, 'entry', 21, 10).setScale(.74);
    const menu = project({ x: 4.96, y: 0 });
    const artwork = project({ x: 9.82, y: 0 });
    this.scenery.push(
      this.add.image(menu.x, menu.y - 52, 'coffeeMenu').setDepth(-7),
      this.add.image(artwork.x, artwork.y - 71, 'coffeePrint').setDepth(-7),
    );

    this.scenery.push(this.add.image(boss.x + 1, boss.y - 65, 'managerPlatform').setOrigin(.5, 0).setDepth(mgr(10)));
    this.scenery.push(this.add.image(boss.x + 18, boss.y - 91, 'managerChair').setOrigin(.5, 0).setDepth(mgr(20)));
    this.body = this.add.sprite(boss.x + 26, boss.y - 92, 'commander_catgirl', 0).setOrigin(.5, 0).setDepth(mgr(30)).setScale(1.14);
    this.scenery.push(this.add.image(boss.x, boss.y - 96, 'managerDesk').setOrigin(.5, 0).setDepth(mgr(40)));
    this.managerPanels = this.add.image(boss.x, boss.y - 96, 'manager-screens-0').setOrigin(.5, 0).setDepth(mgr(40) + .1);
    this.managerLights = [
      this.add.image(boss.x - 21, boss.y - 28, 'softLight').setDisplaySize(102, 40).setTint(0xad79fa),
      this.add.image(boss.x + 16, boss.y - 25, 'softLight').setDisplaySize(59, 27).setTint(0xffb56b),
    ];
    for (const pool of this.managerLights) pool.setDepth(mgr(40) + .2).setBlendMode(Phaser.BlendModes.ADD);
    this.daybeam = this.add.image(-274, -60, 'daylight').setOrigin(0).setBlendMode(Phaser.BlendModes.ADD).setDepth(-1);
    this.duskbeam = this.add.image(-274, -66, 'sunset').setOrigin(0).setBlendMode(Phaser.BlendModes.ADD).setDepth(-.9);
    this.rain = this.add.graphics().setDepth(-2);

    const sign = project({ x: 6.31, y: 0 });
    this.neonGlow = this.add.image(sign.x, sign.y - 98, 'softLight').setDepth(83).setTint(0x48c7f4)
      .setDisplaySize(143, 64).setRotation(Math.atan(.5)).setBlendMode(Phaser.BlendModes.ADD);
    this.neonFrame = this.add.graphics().setPosition(sign.x, sign.y - 98).setDepth(84);
    this.neon = this.add.text(sign.x, sign.y - 98, 'NET CAFE', {
      fontFamily: 'monospace', fontStyle: 'bold', fontSize: '12px', color: '#e7b6a0', letterSpacing: 2,
    }).setOrigin(.5).setRotation(Math.atan(.5)).setDepth(90).setResolution(2);
    const queue = project({ x: 8.75, y: 0 });
    this.queueFrame = this.add.graphics().setPosition(queue.x, queue.y - 92).setDepth(94);
    this.queue = this.add.text(queue.x, queue.y - 92, '排队 —', {
      fontFamily: font, fontStyle: 'bold', fontSize: '10px', color: '#ffcf91',
      padding: { x: 7, y: 3 },
    }).setOrigin(.5).setRotation(Math.atan(.5)).setDepth(95).setResolution(2).setInteractive({ useHandCursor: true });
    this.queue.on('pointerup', () => { if (!this.moved) useUiStore.getState().navigate('tasks'); });

    this.goalGlow = this.add.image(boss.x - 2, boss.y - 114, 'softLight').setDisplaySize(168, 46)
      .setTint(0xb985db).setBlendMode(Phaser.BlendModes.ADD).setDepth(mgr(94));
    this.board = this.add.graphics().setPosition(boss.x - 2, boss.y - 116).setDepth(mgr(95));
    this.goal = this.add.text(boss.x - 44, boss.y - 125, '当前目标', {
      fontFamily: font, fontSize: '9px', fontStyle: 'bold', color: '#1e2430',
    }).setDepth(mgr(95) + .05).setResolution(2);
    this.score = this.add.text(boss.x + 53, boss.y - 110, '—', { fontFamily: 'monospace', fontSize: '8px', color: '#f4d6b1' })
      .setOrigin(1, 0).setDepth(mgr(95) + .1).setResolution(2);
    this.bindHit(this.add.zone(boss.x, boss.y - 115, 128, 30).setDepth(mgr(95) + .2).setInteractive({ useHandCursor: true }),
      'commander', () => ({ x: boss.x + 20, y: boss.y - 69 }), () => this.select('commander'));
    this.bindHit(this.add.zone(boss.x + 10, boss.y - 44, 106, 70).setDepth(mgr(95)).setInteractive({ useHandCursor: true }),
      'commander', () => ({ x: boss.x + 20, y: boss.y - 64 }), () => this.select('commander'));

    this.fx = this.add.graphics().setDepth(depth(managerPosition, 10)).setBlendMode(Phaser.BlendModes.ADD);
    this.lamps = this.add.graphics().setDepth(depth({ x: 8.85, y: 1.19 }, 80)).setBlendMode(Phaser.BlendModes.ADD);
    this.selection = this.add.graphics().setDepth(mgr(95));
    this.input.on('pointerdown', (pointer: Phaser.Input.Pointer) => {
      this.dragStart = { x: pointer.x, y: pointer.y }; this.moved = false;
    });
    this.input.on('pointermove', (pointer: Phaser.Input.Pointer) => {
      if (!pointer.isDown || !this.dragStart) return;
      const dx = pointer.x - this.dragStart.x, dy = pointer.y - this.dragStart.y;
      if (!this.moved && Math.hypot(dx, dy) < 5) return;
      this.dragStart = { x: pointer.x, y: pointer.y };
      this.moved = true;
      this.move = undefined;
      this.position.x -= dx / this.position.zoom;
      this.position.y -= dy / this.position.zoom;
      this.clampPosition();
      this.applyCamera();
      if (this.ui.hover) useUiStore.setState({ hover: null });
    });
    this.input.on('pointerup', () => { this.dragStart = undefined; });
    this.input.on('gameout', () => useUiStore.setState({ hover: null }));
    this.input.on('wheel', (pointer: Phaser.Input.Pointer, _objects: unknown, _dx: number, delta: number) => {
      pointer.event.preventDefault();
      if (!this.move) this.ui.changeZoom(delta > 0 ? -1 : 1);
    });
    this.scale.on('resize', this.resize, this);
    const parent = this.game.canvas.parentElement!;
    this.sizeObserver = new ResizeObserver(() => {
      if (this.scale.getParentBounds()) this.scale.refresh();
    });
    this.sizeObserver.observe(parent);
    const unbind = bindScene(this);
    const cleanup = () => { unbind(); this.sizeObserver?.disconnect(); this.scale.off('resize', this.resize, this); };
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, cleanup);
    this.game.events.once(Phaser.Core.Events.DESTROY, cleanup);
  }

  private prop(x: number, y: number, key: string, height: number, layer = 20) {
    const pos = project({ x, y });
    const image = this.add.image(pos.x, pos.y - height, key).setOrigin(.5, 0).setDepth(depth({ x, y }, layer));
    this.scenery.push(image);
    return image;
  }

  private rebuildRoom(capacity: number) {
    for (const old of this.walls) { const key = old.texture.key; old.destroy(); this.textures.remove(key); }
    const { width, height } = roomDimensions(capacity);
    const art = buildRoom(width, height);
    this.walls = [art.base, ...art.windows].map((canvas, i) => {
      const key = `room-${++this.roomRevision}`;
      this.textures.addCanvas(key, canvas);
      return this.add.image(art.x, art.y, key).setOrigin(0).setDepth(-20 + i);
    });
    this.room = { x: art.x, y: art.y, w: art.base.width, h: art.base.height };
    this.panes = art.panes;
    this.lightTime = -1;
  }

  sync(s: Entities, reset: boolean) {
    const previousFocus = this.focusedSeat();
    const capacity = Math.max(s.runtimeSettings?.maxConcurrency ?? 4,
      ...s.seats.filter((seat) => seat.status !== 'free').map((seat) => seat.slotIndex + 1));
    if (capacity !== this.capacity) {
      const initial = this.capacity === 0;
      this.capacity = capacity;
      this.rebuildRoom(capacity);
      if (this.ui && this.ui.fit && this.ui.selected === null) this.frame(initial ? 0 : 350);
    }
    this.quotas = s.providerQuotas;
    const variant = s.hasSnapshot && s.commander?.agent.avatarVariant === 'commander_gpt' ? 'commander_gpt' : 'commander_catgirl';
    if (this.body && this.body.texture.key !== variant) this.body.setTexture(variant);
    this.commanderStatus = s.commander?.agent.status ?? 'idle';
    if (reset) {
      this.dispatches = [];
      this.pointedUntil = 0;
    }
    const goal = s.commander?.goal;
    this.goalComplete = isCommanderGoalComplete(s);
    const label = (this.goalComplete ? '✓ ' : '') + (goal?.currentGoal || (s.hasSnapshot ? '当前目标待下达' : '等待同步'));
    this.goal.setText(label.length > 13 ? label.slice(0, 12) + '…' : label);
    this.score.setText(goal ? goal.completedSubtasks + '/' + goal.totalSubtasks : '—');
    this.goalProgress = goal && goal.totalSubtasks > 0 ? Math.min(1, goal.completedSubtasks / goal.totalSubtasks) : 0;
    this.paintGoal(this.ui?.timeValue ?? 0);
    this.queue.setText('排队 ' + (s.hasSnapshot ? s.queuedTaskCount : '—'));
    const seats = new Map(s.seats.map((seat) => [seat.slotIndex, seat]));
    this.bindings.clear();
    for (const seat of s.seats) {
      if (seat.agentId) this.bindings.set(seat.agentId, seat.slotIndex);
      if (seat.taskId) this.bindings.set(seat.taskId, seat.slotIndex);
    }
    const agents = new Map(s.agents.map((agent) => [agent.id, agent]));
    const tasks = new Map(s.tasks.map((task) => [task.id, task]));
    for (const [slot, view] of this.seats) if (!seats.has(slot)) {
      view.destroy();
      this.seats.delete(slot);
    }
    for (const [slot, seat] of seats) {
      const current = this.seats.get(slot);
      const view = current ?? new SeatController(this, slot);
      this.seats.set(slot, view);
      view.sync(seat, agents.get(seat.agentId ?? ''), tasks.get(seat.taskId ?? ''),
        s.pendingApprovals.some((a) => a.taskId === seat.taskId), reset);
      if (!current) this.lightTime = -1;
    }
    if (this.ui && previousFocus !== this.focusedSeat()) this.frame(350);
  }

  activity(events: readonly AgentEvent[], dispatchPulses: readonly DispatchPulse[] = []) {
    for (const event of events) {
      const slot = this.bindings.get(event.taskId ?? event.agentId);
      if (slot !== undefined) this.seats.get(slot)?.activity(event.type, this.stamp);
    }
    for (const item of dispatchPulses) {
      this.pulse(seatPosition(item.slotIndex));
    }
  }

  connection(status: ReturnType<typeof useConnectionStore.getState>['status']) { this.net = status; }

  syncUi(s: Ui, prev?: Ui) {
    this.ui = s;
    const visible = s.route === 'overview' && !s.maximized && !s.roster;
    const wasVisible = prev?.route === 'overview' && !prev.maximized && !prev.roster;
    if (visible && prev && !wasVisible && this.pauseAt) {
      this.pauseAt = 0;
      this.game.loop.wake();
    }
    if (!visible && (!prev || wasVisible)) {
      this.pauseAt = this.stamp;
      this.game.loop.sleep();
    }
    if (s.quietVisuals && !prev?.quietVisuals) this.dispatches = [];
    if (!prev || s.selected !== prev.selected || s.selectedTaskId !== prev.selectedTaskId || s.fitRevision !== prev.fitRevision || s.zoom !== prev.zoom || s.fit !== prev.fit) {
      if (prev && s.fitRevision !== prev.fitRevision) this.focusAll = true;
      else if (!prev || s.selected !== prev.selected || s.selectedTaskId !== prev.selectedTaskId || s.zoom !== prev.zoom) this.focusAll = false;
      if (!prev) this.frame(0);
      else this.frame(s.selected !== prev.selected || s.fitRevision !== prev.fitRevision ? 350 : 200);
    }
  }

  bindHit(zone: Phaser.GameObjects.Zone, target: Target, anchor: () => { x: number; y: number }, click: () => void) {
    zone.on('pointerover', () => {
      if (this.moved && this.input.activePointer.isDown || !this.ui) return;
      const world = anchor(), canvas = this.game.canvas.getBoundingClientRect(), camera = this.cameras.main;
      const x = canvas.left + (world.x - camera.midPoint.x) * camera.zoom + camera.width / 2;
      const y = canvas.top + (world.y - camera.midPoint.y) * camera.zoom + camera.height / 2;
      useUiStore.setState({ hover: { target, x, y } });
    });
    zone.on('pointerout', () => {
      if (useUiStore.getState().hover?.target === target) useUiStore.setState({ hover: null });
    });
    zone.on('pointerup', () => { if (!this.moved) click(); });
  }

  select(target: Target) { useUiStore.getState().select(target); }
  openApprovals() { useUiStore.getState().navigate('approvals'); }
  private pulse(iso: Iso) {
    const now = this.stamp;
    this.pointedUntil = now + 560;
    if (this.ui?.quietVisuals) return;
    this.dispatches = [...this.dispatches.filter((entry) => now - entry.start < 400), { start: now, iso }].slice(-2);
  }

  private focusedSeat() {
    const ui = this.ui;
    if (!ui || ui.readOnlyTask || ui.selected === null || ui.selected === 'commander') return undefined;
    const slot = ui.selectedTaskId ? this.bindings.get(ui.selectedTaskId) : ui.selected;
    const seat = typeof slot === 'number' ? this.seats.get(slot) : undefined;
    return seat?.status === 'active' || seat?.status === 'allocated' ? seat : undefined;
  }

  private targetCamera() {
    const { x, y, w, h } = this.room;
    const cam = this.cameras.main;
    if (this.ui.selected !== null && !this.focusAll) {
      const pos = this.ui.selected === 'commander' ? boss : this.focusedSeat()?.pos;
      if (pos) {
        this.focusZoom = Math.max(1.1, Math.min(2.25, cam.width / 190, cam.height / 220));
        return { x: pos.x, y: pos.y - 27, zoom: this.ui.fit ? this.focusZoom : this.ui.zoom };
      }
    }
    return { x: x + w / 2, y: y + h / 2 - 5, zoom: this.ui.fit ? Math.max(.25, Math.min(3, (cam.width - 52) / w, (cam.height - 31) / h)) : this.ui.zoom };
  }

  private frame(length: number) {
    if (!this.ui) return;
    if (!length) {
      this.position = this.targetCamera();
      this.applyCamera();
    } else this.move = { ...this.position, start: this.stamp, length };
  }

  private resize() { if (this.ui && !this.move) this.frame(0); }

  private clampPosition() {
    const { x, y, w, h } = this.room;
    const p = this.position;
    p.x = Phaser.Math.Clamp(p.x, x, x + w);
    p.y = Phaser.Math.Clamp(p.y, y, y + h);
  }

  private applyCamera() {
    const { x, y, zoom } = this.position;
    this.cameras.main.setZoom(zoom).centerOn(x, y);
    if (!this.move && Math.abs(zoom - this.ui.visualZoom) > .005) useUiStore.setState({ visualZoom: zoom });
  }

  private paintGoal(time: number) {
    const color = (day: number, dusk: number, night: number) => mixColor(day, dusk, night, time);
    const ink = time < .30 ? 0x1e2430 : color(0xffffff, 0xffe9cd, 0xeff3fa);
    const gold = color(0xcd8b2f, 0xefad78, 0xffca90);
    this.goal.setColor(hexColor(ink));
    this.score.setColor(hexColor(ink));
    this.goalGlow.setAlpha(mix(0, .22, .42, time));
    this.board.clear()
      .fillStyle(0x231529, mix(.16, .24, .35, time)).fillRoundedRect(-64, -11, 128, 32, 6)
      .fillStyle(color(0xfaf7f0, 0x302936, 0x142032), mix(.98, .94, .92, time)).fillRoundedRect(-63, -14, 126, 32, 6)
      .lineStyle(1, color(0xdcd3c2, 0xc49171, 0xaf8cca), .95).strokeRoundedRect(-63, -14, 126, 32, 6)
      .fillStyle(color(0xe5dcd0, 0x624c5a, 0x434760)).fillRoundedRect(-51, 8, 75, 3, 1)
      .fillStyle(gold).fillPoints([pt(-53,-10),pt(-51,-6),pt(-47,-4),pt(-51,-2),pt(-53,2),pt(-55,-2),pt(-59,-4),pt(-55,-6)], true);
    if (this.goalProgress > 0) this.board
      .fillStyle(this.goalComplete ? color(0x167666, 0x69c6ab, 0x8ad9c2) : gold)
      .fillRoundedRect(-51, 8, 75 * this.goalProgress, 3, 1);
  }

  private paintWallSigns(time: number) {
    const plate = (w: number, h: number) => [pt(-w,-w/2-h),pt(w,w/2-h),pt(w,w/2+h),pt(-w,-w/2+h)];
    const neon = mixColor(0xbb8d71, 0x83cfe6, 0x87eeff, time);
    this.neon.setColor(hexColor(mixColor(0xf1d7b8, 0xb7eff6, 0xc9fbff, time)));
    this.neonGlow.setAlpha(mix(.02, .38, .82, time));
    this.neonFrame.clear().fillStyle(mixColor(0x553b40, 0x27313f, 0x18293a, time), .95)
      .fillPoints(plate(45, 11), true)
      .lineStyle(4, neon, mix(0, .17, .24, time)).strokePoints(plate(43, 9), true)
      .lineStyle(1.1, neon, .94).strokePoints(plate(43, 9), true);
    const rim = mixColor(0xad7d55, 0xd29370, 0xbb8c6f, time);
    this.queue.setColor(hexColor(mixColor(0xffd393, 0xffc884, 0xffbc70, time)));
    this.queueFrame.clear().fillStyle(0x382933).fillPoints(plate(26, 10), true)
      .lineStyle(1, rim).strokePoints(plate(25, 9), true)
      .lineStyle(1, 0x715259).strokePoints(plate(22, 7), true)
      .fillStyle(rim).fillRect(-24, -19, 2, 2).fillRect(23, 19, 2, 2);
  }

  private light(time: number) {
    if (this.lightTime === time) return;
    this.lightTime = time;
    const tint = mixColor(0xfffdf8, 0xe4b39a, 0x526eac, time);
    this.walls[0]?.setTint(tint);
    this.walls[1]?.setAlpha(1);
    this.walls[2]?.setAlpha(mix(0, 1, 1, time));
    this.walls[3]?.setAlpha(mix(0, 0, 1, time));
    for (const part of this.scenery) part.setTint(tint);
    this.body.setTint(mixColor(0xffffff, 0xf4c6b1, 0x99a1d0, time));
    for (const seat of this.seats.values()) seat.light(tint, mixColor(0xffffff, 0xf1c4b6, 0x9da9d6, time));
    this.daybeam.setAlpha(mix(.21, 0, 0, time));
    this.duskbeam.setAlpha(mix(0, .26, 0, time));
    this.managerLights[0].setAlpha(mix(.06, .36, .66, time));
    this.managerLights[1].setAlpha(mix(.05, .25, .57, time));
    this.paintWallSigns(time);
    this.paintGoal(time);
  }

  update() {
    if (!this.ui) return;
    const now = this.stamp;
    if (this.move) {
      const goal = this.targetCamera();
      const p = Math.min(1, (now - this.move.start) / this.move.length);
      const t = 1 - (1 - p) ** 3;
      this.position = { x: this.move.x + (goal.x - this.move.x) * t, y: this.move.y + (goal.y - this.move.y) * t,
        zoom: this.move.zoom + (goal.zoom - this.move.zoom) * t };
      if (p === 1) this.move = undefined;
      this.applyCamera();
    }
    const { selected, timeValue, quietVisuals } = this.ui;
    this.light(timeValue);
    const commanderBusy = this.commanderStatus === 'running';
    const gesture = now < this.pointedUntil ? 'point' : commanderBusy || now % 7600 > 5900 ? 'scan' : 'idle';
    const step = quietVisuals ? 0 : Math.floor(now / (commanderBusy ? 210 : 310)) % 4;
    this.body.setFrame(gestures.indexOf(gesture) * 4 + step);
    this.managerPanels.setTexture('manager-screens-' + (step % 2));
    const focused = this.focusedSeat();
    for (const seat of this.seats.values()) seat.update(now, timeValue, quietVisuals, focused === seat);
    this.selection.clear();
    if (selected === 'commander') {
      const left = pt(boss.x-67,boss.y), right = pt(boss.x+66,boss.y);
      this.selection.lineStyle(1.25, 0x7effe6, .28).strokePoints([left, pt(boss.x,boss.y-31), right]);
      this.selection.lineStyle(1.8, 0x7effe6, .96).strokePoints([left, pt(boss.x,boss.y+38), right]);
    }
    const rack = project({ x: 9.32, y: .8 });
    const on = this.net === 'connected' || this.net === 'demo';
    const lamp = on ? 0x92ffbf : 0xffbe76;
    const alpha = quietVisuals ? .65 : .52 + Math.sin(now / 324) * .4;
    this.lamps.clear().fillStyle(lamp, alpha).fillRect(rack.x - 17, rack.y - 44, 3, 2);
    const drawMeter = (offsetX: number, pct: number | null, status: string | undefined, normalColor: number) => {
      const baseY = rack.y - 26;
      const trackH = 12;
      this.lamps.fillStyle(0x161b28, .72).fillRect(rack.x + offsetX, baseY - trackH, 3, trackH);
      if (status === 'unavailable' || pct === null) {
        this.lamps.fillStyle(0x7c8799, .45).fillRect(rack.x + offsetX, baseY - 2, 3, 2);
        return;
      }
      const color = pct <= 5 ? 0xff6b6b : pct <= 20 ? 0xffbe55 : normalColor;
      const fillH = Math.max(2, Math.round(trackH * Math.max(0, Math.min(100, pct)) / 100));
      this.lamps.fillStyle(color, .9).fillRect(rack.x + offsetX, baseY - fillH, 3, fillH);
    };
    drawMeter(-12, this.quotas?.gemini.primaryRemainingPercent ?? null, this.quotas?.gemini.status, 0xb985ff);
    drawMeter(-7, this.quotas?.codex.primaryRemainingPercent ?? null, this.quotas?.codex.status, 0x5eead4);
    this.drawPulses(now, quietVisuals);
    this.rain.clear();
    if (!quietVisuals && timeValue > .64) {
      this.rain.lineStyle(.8, 0xaeddfb, (timeValue - .64) * .79);
      for (const { side, a, b, seed } of this.panes) {
        const middle = (a + b) / 2;
        for (let i = 0; i < 8; i++) {
          const u = a + .22 + (b - a - .44) * (i + .19) / 8;
          if (Math.abs(u - middle) < .13) continue;
          const h = 118 - (now / (19 + i % 3 * 4) + i * 17 + seed) % 78;
          if (h > 88 && h < 104) continue;
          const x = side * u * 32;
          const y = u * 16 - h;
          this.rain.lineBetween(x, y, x - 2.8, y + 7 + i % 3);
        }
      }
    }
  }

  private drawPulses(now: number, quiet: boolean) {
    this.fx.clear();
    if (quiet) return;
    this.dispatches = this.dispatches.filter(({ start }) => now - start < 400);
    for (const { start, iso } of this.dispatches) {
      const points = [boss, project({ x: managerPosition.x + 1, y: managerPosition.y }),
        project({ x: iso.x, y: managerPosition.y }), project(iso)];
      const phase = (now - start) / 400;
      this.fx.lineStyle(1, 0x62eacd, (1 - phase) * .4);
      this.fx.strokePoints(points.map(({ x, y }) => pt(x, y)), false);
      const pos = phase * 3;
      const a = points[Math.min(2, Math.floor(pos))], b = points[Math.min(3, Math.floor(pos) + 1)];
      const f = pos % 1;
      const x = a.x + (b.x - a.x) * f, y = a.y + (b.y - a.y) * f;
      this.fx.fillStyle(0x78ffe1, .57).fillEllipse(x, y, 16, 8).fillStyle(0xeafff5, .9).fillRect(x - 1, y - 1, 3, 3);
    }
  }
}

