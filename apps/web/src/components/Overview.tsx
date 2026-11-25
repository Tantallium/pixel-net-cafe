import { useEffect, useRef } from 'react';
import { Focus, List, Minus, Plus, Volume2, VolumeX } from 'lucide-react';
import { toggleDemoSeat } from '../api/demo';
import { isCommanderGoalComplete, useConnectionStore, useEntityStore } from '../stores/domain';
import { useUiStore } from '../stores/ui';
import { agentStatus } from './data';
import { Avatar } from './Workbench';

export function PhaserCanvasHost({ hidden }: { hidden: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const parent = host.current!;
    let stop = false;
    let game: import('phaser').Game | undefined;
    void Promise.all([import('phaser'), import('../scenes/CafeScene')]).then(([{ default: Phaser }, { CafeScene }]) => {
      if (stop) return;
      game = new Phaser.Game({
        type: Phaser.AUTO, parent, transparent: true, pixelArt: true, antialias: false, roundPixels: true,
        scene: CafeScene, audio: { noAudio: true }, banner: false,
        scale: { mode: Phaser.Scale.RESIZE, width: parent.clientWidth, height: parent.clientHeight },
        fps: { target: 60 }, input: { mouse: { preventDefaultWheel: true } },
      });
      game.events.once(Phaser.Core.Events.READY, () => {
        if (!game?.canvas) return;
        game.canvas.setAttribute('role', 'img');
        game.canvas.setAttribute('aria-label', '等距像素网吧场景');
      });
    });
    return () => {
      stop = true;
      if (game) { game.loop.wake(); game.destroy(true); }
    };
  }, []);
  return <div className={'canvas-host ' + (hidden ? 'canvas-hidden' : '')} ref={host} aria-hidden={hidden} />;
}

export function CanvasControlCluster() {
  const zoom = useUiStore((s) => s.zoom);
  const visualZoom = useUiStore((s) => s.visualZoom);
  const fit = useUiStore((s) => s.fit);
  const quiet = useUiStore((s) => s.quietVisuals);
  const roster = useUiStore((s) => s.roster);
  const { changeZoom, fitAll } = useUiStore.getState();
  return <div className="canvas-controls" aria-label="画布控制">
    {!roster && <>
      <div className="zoom-group"><button title="缩小" aria-label="缩小" onClick={() => changeZoom(-1)}><Minus size={15} /></button>
        <span title={fit ? '自适应缩放' : '缩放比例'}>{Math.round(100 * (fit ? visualZoom : zoom)) + '%'}</span>
        <button title="放大" aria-label="放大" onClick={() => changeZoom(1)}><Plus size={15} /></button></div>
      <button onClick={fitAll} title="全览（F）"><Focus size={15} /><span>全览</span><kbd>F</kbd></button>
      <button aria-pressed={quiet} onClick={() => useUiStore.setState({ quietVisuals: !quiet })} title="安静模式">
        {quiet ? <VolumeX size={15} /> : <Volume2 size={15} />}<span>安静模式</span></button>
    </>}
    <button aria-pressed={roster} onClick={() => useUiStore.setState({ roster: !roster })} title="切换工位列表">
      <List size={15} /><span>{roster ? '返回画布' : '工位列表'}</span>
    </button>
  </div>;
}

export function DemoSeatControl() {
  const demo = useConnectionStore((s) => s.status === 'demo');
  const fourth = useEntityStore((s) => s.seats.find((seat) => seat.slotIndex === 3)?.status);
  const label = fourth === 'allocated' ? '席位分配中' : fourth === 'releasing' ? '重新分配席位 #4' : fourth === 'active' ? '释放席位 #4' : '派单至席位 #4';
  return demo && fourth && <div className="overview-head">
    <button type="button" onClick={toggleDemoSeat} disabled={fourth === 'allocated'}>{label}</button>
  </div>;
}

export function CompactRosterFallback() {
  const commander = useEntityStore((s) => s.commander);
  const complete = useEntityStore(isCommanderGoalComplete);
  const agents = useEntityStore((s) => s.agents);
  const seats = useEntityStore((s) => s.seats);
  const hasSnapshot = useEntityStore((s) => s.hasSnapshot);
  const { select } = useUiStore.getState();
  if (!hasSnapshot) return <section className="roster" aria-label="工位列表"><h1>工位列表</h1><p>等待工位数据同步。</p></section>;
  return <section className="roster" aria-label="工位列表">
    <header><h1>工位列表</h1><span>{seats.filter((seat) => seat.status === 'active' || seat.status === 'allocated').length}/{seats.length} 在席</span></header>
    <button className="roster-row" onClick={() => select('commander')}>
      <Avatar variant={commander?.agent.avatarVariant} /><span><strong>{commander?.agent.name ?? '店长'}</strong>
        <small>{(complete ? '最近完成 · ' : '') + (commander?.goal.currentGoal || '当前目标待下达')}
          {commander?.goal.currentGoal && ' · ' + commander.goal.completedSubtasks + '/' + commander.goal.totalSubtasks}</small></span>
      {commander && <span className={'state ' + commander.agent.status}>{agentStatus[commander.agent.status]}</span>}
    </button>
    {seats.map((s) => {
      const agent = agents.find((a) => a.id === s.agentId);
      return <button className={'roster-row ' + (s.status === 'free' ? 'roster-free' : '')} key={s.id}
        disabled={s.status === 'free'} onClick={() => select(s.slotIndex)}>
        {agent && <Avatar variant={agent.avatarVariant} />}
        <span><strong>{agent?.name ?? '空闲席位槽'}</strong><small>席位 #{s.slotIndex + 1}</small></span>
        {agent && <span className={'state ' + agent.status}>{agentStatus[agent.status]}</span>}
      </button>;
    })}
  </section>;
}
