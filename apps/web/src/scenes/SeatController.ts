import Phaser from 'phaser';
import type { Agent, AgentEventType, Task, Seat } from '@pixel-net-cafe/shared';
import { appearances, appearance, gestures, type Gesture } from './assets/characters';
import type { ScreenMode } from './assets/furniture';
import { depth, project, seatPosition } from './iso';
import type { CafeScene } from './CafeScene';
import { hexColor, mix, mixColor } from '../themes/time';

export class SeatController {
  readonly iso;
  readonly pos;
  private base;
  private chair;
  private human;
  private desk;
  private monitor;
  private wire;
  private indicator;
  private badge;
  private glow;
  private socketLight;
  private screenLight;
  private lampLight;
  private label;
  private labelBacking;
  private hit;
  private badgeHit;
  private data?: Seat;
  private member?: Agent;
  private task?: Task;
  private approval = false;
  private transition: 'none' | 'in' | 'out' | 'swap' = 'none';
  private transitionAt = 0;
  private pose: Gesture = 'idle';
  private screen: ScreenMode = 'boot';
  private poseAt = -500;
  private focus?: { type: AgentEventType; until: number };
  private variant = appearances[1] as typeof appearances[number];
  private tint = 0xffffff;
  private labelTime = -1;

  constructor(private scene: CafeScene, readonly slot: number) {
    const iso = this.iso = seatPosition(slot);
    const { x, y } = this.pos = project(iso);
    const d = (layer: number) => depth(iso, layer);
    this.base = scene.add.image(x, y + 1, 'socket').setDepth(d(0));
    this.socketLight = scene.add.image(x, y + 1, 'softLight').setDisplaySize(25, 14).setTint(0x70f2d0)
      .setDepth(d(0) + .1).setBlendMode(Phaser.BlendModes.ADD);
    this.chair = scene.add.image(x + 9, y - 77, 'chair').setOrigin(.5, 0).setDepth(d(20));
    this.human = scene.add.sprite(x + 13, y - 66, this.variant, 0).setOrigin(.5, 0).setDepth(d(30)).setScale(1.08);
    this.desk = scene.add.image(x, y - 75, 'desk').setOrigin(.5, 0).setDepth(d(40));
    this.monitor = scene.add.image(x, y - 75, 'screen-boot-0').setOrigin(.5, 0).setDepth(d(40) + .1);
    this.wire = scene.add.image(x, y - 75, 'blueprint-0').setOrigin(.5, 0).setDepth(d(40) + .2);
    this.glow = scene.add.graphics().setPosition(x, y).setDepth(d(80)).setBlendMode(Phaser.BlendModes.ADD);
    this.screenLight = scene.add.image(x - 10, y - 14, 'softLight').setDisplaySize(90, 32)
      .setDepth(d(40) + .15).setBlendMode(Phaser.BlendModes.ADD);
    this.lampLight = scene.add.image(x + 32, y - 19, 'softLight').setDisplaySize(42, 27)
      .setDepth(d(40) + .35).setBlendMode(Phaser.BlendModes.ADD);
    this.indicator = scene.add.graphics().setPosition(x, y).setDepth(d(40) + .3);
    this.badge = scene.add.graphics().setPosition(x + 16, y - 63).setDepth(d(95));
    this.labelBacking = scene.add.graphics().setDepth(d(94));
    this.label = scene.add.text(x, y + 21, '', {
      fontFamily: 'Microsoft YaHei, sans-serif', fontSize: '7px', color: '#372b26',
    }).setOrigin(.5, 0).setDepth(d(95)).setResolution(2);
    this.hit = scene.add.zone(x, y - 10, 91, 57).setDepth(d(95) + .4).setInteractive({ useHandCursor: true });
    this.badgeHit = scene.add.zone(x + 16, y - 63, 20, 18).setDepth(d(95) + .6);
    scene.bindHit(this.hit, slot, () => ({ x: x + 13, y: this.status === 'free' ? y : y - 53 }), () => {
      if (this.status !== 'free') scene.select(slot);
    });
    scene.bindHit(this.badgeHit, slot, () => ({ x: x + 15, y: y - 47 }), () => scene.openApprovals());
  }

  get status() { return this.data?.status ?? 'free'; }
  get taskId() { return this.data?.taskId; }

  sync(seat: Seat | undefined, agent: Agent | undefined, task: Task | undefined, approval: boolean, reset: boolean) {
    const before = this.status;
    const previousTask = this.data?.taskId;
    this.data = seat;
    this.approval = approval;
    if (before === 'free' || this.status !== 'free') {
      this.member = agent;
      this.task = task;
    }
    if (agent) this.variant = appearance(agent.avatarVariant);
    if (previousTask !== seat?.taskId) this.focus = undefined;
    if (reset) {
      this.transition = 'none';
      this.poseAt = -500;
    } else if (before !== 'free' && (this.status === 'allocated' || this.status === 'active')
      && (before === 'releasing' || previousTask !== seat?.taskId)) {
      this.transition = 'swap';
      this.transitionAt = this.scene.stamp;
    } else if (before === 'free' && this.status !== 'free') {
      this.transition = 'in';
      this.transitionAt = this.scene.stamp;
    } else if (this.status === 'releasing' && before !== 'releasing') {
      this.transition = 'out';
      this.transitionAt = this.scene.stamp;
    } else if (this.status === 'free' && before !== 'free' && this.transition === 'none' && before !== 'releasing') {
      this.transition = 'out';
      this.transitionAt = this.scene.stamp;
    }
    if (this.status === 'free') this.hit.setSize(76, 38).setPosition(this.pos.x, this.pos.y);
    else this.hit.setSize(95, 70).setPosition(this.pos.x, this.pos.y - 30);
    this.hit.input!.hitArea.setTo(0, 0, this.hit.width, this.hit.height);
    const y = this.pos.y + (this.status === 'free' ? 22 : 20);
    const text = this.status === 'free' ? '席位 #' + (this.slot + 1) + ' · 空闲' :
      (this.member?.name ?? '工位') + ' · 席位 #' + (this.slot + 1);
    if (this.label.text !== text || this.label.y !== y) {
      this.label.setY(y).setText(text);
      this.labelTime = -1;
    }
  }

  activity(type: AgentEventType, now: number) {
    if (type === 'tool_end') this.focus = undefined;
    else this.focus = { type, until: now + (type === 'file_change' ? 500 : 1800) };
  }

  light(color: number, person: number) {
    if (this.tint === color) return;
    this.tint = color;
    this.chair.setTint(color);
    this.human.setTint(person);
    this.desk.setTint(color);
    this.base.setTint(color);
  }

  private shadeLabel(time: number) {
    if (this.labelTime === time) return;
    this.labelTime = time;
    const { x, y, width, height } = this.label;
    const bg = mixColor(0xfff3de, 0x392a35, 0x1e293a, time);
    this.label.setColor(hexColor(time < .3 ? 0x42332d : mixColor(0xffffff, 0xffe5cb, 0xe4eff8, time)));
    this.labelBacking.clear().fillStyle(0x1f1526, .14).fillRoundedRect(x - width / 2 - 5, y - 1, width + 10, height + 4, 5)
      .fillStyle(bg, .84).fillRoundedRect(x - width / 2 - 5, y - 2, width + 10, height + 4, 5);
  }

  update(now: number, time: number, quiet: boolean, selected: boolean) {
    const el = now - this.transitionAt;
    if ((this.transition === 'in' && el >= 600) || (this.transition === 'out' && el >= 650) ||
      (this.transition === 'swap' && el >= 300)) this.transition = 'none';
    const pending = this.approval || this.task?.status === 'waiting' || this.member?.status === 'waiting';
    const event = this.focus && now < this.focus.until ? this.focus.type : null;
    const error = this.task?.status === 'failed' || this.member?.status === 'error' || event === 'error';
    const starting = this.task?.status === 'starting' || this.status === 'allocated';
    let goal: Gesture = 'type';
    let screen: ScreenMode = 'code';
    if (starting) { goal = 'idle'; screen = 'boot'; }
    if (event === 'tool_start') { goal = 'tool'; screen = 'terminal'; }
    if (event === 'file_change') screen = 'diff';
    if (pending) { goal = 'wait'; screen = 'lock'; }
    if (error) { goal = 'error'; screen = 'error'; }
    if (this.transition === 'out' || this.status === 'releasing') {
      goal = 'wave'; screen = error || this.task?.status === 'cancelled' ? 'error' : 'done';
    }
    if ((this.pose !== goal || this.screen !== screen) &&
        (now - this.poseAt >= 500 || goal === 'wave' || goal === 'wait' || goal === 'error')) {
      this.pose = goal;
      this.screen = screen;
      this.poseAt = now;
    }

    let alpha = 1;
    let humanAlpha = 1;
    let rise = 0;
    let wire = 0;
    if (this.transition === 'in') {
      alpha = Phaser.Math.Clamp((el - 260) / 190, 0, 1);
      rise = 9 * (1 - alpha);
      humanAlpha = Phaser.Math.Clamp((el - 450) / 150, 0, 1);
      wire = el > 190 && el < 455 ? Math.min(1, (455 - el) / 60) : 0;
    } else if (this.transition === 'swap') {
      humanAlpha = Math.min(1, el / 300);
    } else if (this.transition === 'out') {
      alpha = Phaser.Math.Clamp(1 - (el - 240) / 260, 0, 1);
      rise = (1 - alpha) * 12;
      humanAlpha = Phaser.Math.Clamp(1 - el / 280, 0, 1);
      wire = el >= 260 ? Math.max(0, (650 - el) / 390) : 0;
    }
    const occupied = (this.status !== 'free' && !(this.status === 'releasing' && this.transition === 'none')) || this.transition === 'out';
    this.base.setVisible(!occupied || alpha < .9);
    this.socketLight.setVisible(this.base.visible).setAlpha(mix(.10, .18, .39, time));
    for (const part of [this.chair, this.desk, this.monitor]) {
      part.setVisible(occupied && alpha > 0).setAlpha(alpha).setY(this.pos.y - (part === this.chair ? 77 : 75) + rise);
    }
    const frame = quiet ? 0 : Math.floor((now + this.slot * 109) / (this.pose === 'tool' ? 105 : 245)) % 4;
    this.human.setVisible(occupied && humanAlpha > 0).setAlpha(humanAlpha)
      .setY(this.pos.y - 66 + (goal === 'wave' ? -Math.min(4, el / 85) : 0))
      .setTexture(this.variant, gestures.indexOf(this.pose) * 4 + frame);
    this.monitor.setTexture(`screen-${this.screen}-${frame % 2}`);
    this.wire.setVisible(wire > 0).setAlpha(wire).setTexture('blueprint-' +
      Phaser.Math.Clamp(this.transition === 'out' ? 3 - Math.floor((el - 260) / 100) : Math.floor((el - 190) / 65), 0, 3));

    const color = this.screen === 'lock' ? 0xffb54c : this.screen === 'error' ? 0xff6570 :
      this.screen === 'terminal' ? 0x4bd9ff : this.screen === 'boot' ? 0xd7eaff : 0x66e7a2;
    const beacon = quiet || this.screen === 'code' || this.screen === 'error' ? .92 : .85 + Math.sin(now / 340 + this.slot) * .13;
    const lit = occupied && alpha > 0;
    const strength = mix(.08, .37, .74, time) * alpha;
    this.screenLight.setVisible(lit).setAlpha(strength).setTint(color);
    this.lampLight.setVisible(lit).setAlpha(strength * beacon * .86).setTint(color);
    this.shadeLabel(time);
    this.indicator.clear();
    this.glow.clear();
    if (lit) {
      this.indicator.fillStyle(0x342d3b, alpha).fillRoundedRect(28, -31 + rise, 9, 17, 2)
        .fillRect(30, -14 + rise, 5, 3).fillRoundedRect(27, -12 + rise, 11, 3, 1);
      this.indicator.fillStyle(color, beacon * alpha).fillRoundedRect(29, -29 + rise, 7, 12, 2);
      this.indicator.fillStyle(0xfff3d7, .73 * alpha).fillRect(30, -27 + rise, 1, 7).fillRect(32, -29 + rise, 2, 1);
      this.indicator.fillStyle(0x706275, alpha).fillRect(29, -16 + rise, 7, 1).fillRect(28, -12 + rise, 9, 1);
    }
    if (selected || (this.transition === 'in' && el < 240)) {
      const opacity = selected ? .96 : (1 - el / 240);
      const a = new Phaser.Math.Vector2(-53, 0), b = new Phaser.Math.Vector2(0, -28);
      const c = new Phaser.Math.Vector2(53, 0), d = new Phaser.Math.Vector2(0, 29);
      this.indicator.lineStyle(1.4, 0x72ffeb, opacity).strokePoints([a, d, c], false);
      this.indicator.lineStyle(1.2, 0x72ffeb, opacity * (occupied && alpha > .3 ? .28 : 1)).strokePoints([a, b, c], false);
    }
    if (!quiet && this.transition === 'in' && wire > 0) {
      this.glow.fillStyle(0x7effe9, wire);
      for (let i = 0; i < 8; i++) this.glow.fillRect(-40 + i * 11, -11 - ((Math.floor(el / 24) + i * 7) % 27), 1 + i % 2, 1);
    }

    const p0 = occupied && (this.approval || error) && humanAlpha >= .45;
    this.badge.clear();
    if (p0) {
      const y = quiet ? 0 : Math.round(Math.sin(now / 220) * 2);
      this.badge.fillStyle(error ? 0x3e2038 : 0x53364a).fillRoundedRect(-8, y - 7, 16, 14, 3);
      this.badge.fillStyle(error ? 0xff7781 : 0xffc26b);
      if (error) this.badge.fillRect(-1, y - 4, 2, 5).fillRect(-1, y + 3, 2, 2);
      else this.badge.fillPoints([
        new Phaser.Math.Vector2(-5,y-4), new Phaser.Math.Vector2(0,y-6), new Phaser.Math.Vector2(5,y-4),
        new Phaser.Math.Vector2(4,y+2), new Phaser.Math.Vector2(0,y+5), new Phaser.Math.Vector2(-4,y+2),
      ], true);
    }
    if (p0 && this.approval) {
      if (!this.badgeHit.input) this.badgeHit.setInteractive({ useHandCursor: true });
      else this.badgeHit.input.enabled = true;
    } else if (this.badgeHit.input?.enabled) this.badgeHit.disableInteractive();
  }

  destroy() {
    for (const item of [
      this.base, this.socketLight, this.chair, this.human, this.desk, this.monitor, this.wire,
      this.indicator, this.badge, this.glow, this.screenLight, this.lampLight, this.label, this.labelBacking, this.hit, this.badgeHit,
    ]) item.destroy();
  }
}
