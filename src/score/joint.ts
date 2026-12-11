import type { Lane } from './event.js';
import type { Span } from '../reel/transport.js';
import type { ChapterReport } from './timeline.js';
import { fail, integer } from './value.js';

export interface JointWindow {from:number; until:number;}

export interface Fade {
  lane:string;
  category:Lane['category'];
  sequence:number;
  at:number;
  fade:number;
  level:number;
  initial:number;
  /** 计划结束点，用于回放插值。 */
  plannedUntil:number;
  /** 实际占用结束点，停台会提前截断。 */
  until:number;
  /** 停台恢复后进入新的回放段，停台前被取消的渐变不会延续到新段。 */
  epoch:number;
  origin:Span;
}
export interface Pause {
  sequence:number;
  from:number;
  until:number;
}
export interface FadePlan {
  fades:Fade[];
  pauses:Pause[];
}

function fadeValue(fade:Fade,at:number):number {
  if (fade.fade<=0 || at>=fade.plannedUntil) return fade.level;
  return fade.initial+Math.trunc((fade.level-fade.initial)*(at-fade.at)/fade.fade);
}

/** 按节目时序展开渐变。停台会截断在途渐变，恢复不会重新启动被取消的部分。 */
export function fadePlan(chapter:ChapterReport,lanes:readonly Lane[]):FadePlan {
  const known=new Map(lanes.map(l=>[l.id,l]));
  const fades:Fade[]=[];
  const pauses:Pause[]=[];
  const recent=new Map<string,Fade>();
  const open:Set<Fade>=new Set();
  let hold:{sequence:number;from:number}|null=null;
  let epoch=0;
  for (const {event:row,origin} of chapter.actions) {
    if (row.kind==='hold') {
      for (const fade of open) {
        if (fade.plannedUntil>row.at) fade.until=Math.min(fade.until,Math.max(fade.at,row.at));
      }
      open.clear();
      recent.clear();
      hold={sequence:row.sequence,from:row.at};
      continue;
    }
    if (row.kind==='release') {
      if (hold) {
        pauses.push({sequence:hold.sequence,from:hold.from,until:row.at});
        hold=null;
        epoch++;
      }
      continue;
    }
    if (hold) continue;
    const lane=known.get(row.lane);
    if (!lane) continue;
    const previous=recent.get(lane.id);
    const fade:Fade={lane:lane.id,category:lane.category,sequence:row.sequence,at:row.at,fade:row.fade,
      level:row.level,initial:previous?fadeValue(previous,row.at):lane.safe,
      plannedUntil:row.at+row.fade,until:row.at+row.fade,epoch,
      origin:{from:origin.from,until:origin.until}};
    fades.push(fade);
    open.add(fade);
    recent.set(lane.id,fade);
  }
  if (hold) pauses.push({sequence:hold.sequence,from:hold.from,until:chapter.duration});
  return {fades,pauses};
}

export function heldAt(plan:FadePlan,at:number):Pause|null {
  return plan.pauses.find(pause=>pause.from<=at && at<pause.until) ?? null;
}

/** 与 simulate 相同的逐路回放，用于现场按时间片核对。 */
export function plannedLevel(plan:FadePlan,lane:Lane,at:number):number {
  if (heldAt(plan,at)) return lane.safe;
  const epoch=pausesBefore(plan,at);
  let current:Fade|null=null;
  for (const fade of plan.fades) {
    if (fade.lane!==lane.id || fade.epoch!==epoch || fade.at>at) continue;
    current=fade;
  }
  return current?fadeValue(current,at):lane.safe;
}

function pausesBefore(plan:FadePlan,at:number):number {
  let count=0;
  for (const pause of plan.pauses) {
    if (pause.until<=at) count++;
    else break;
  }
  return count;
}

export interface LaneJoint {
  lane:string;
  category:Lane['category'];
  fades:number;
  busy:number;
  planned:number;
  cancelled:number;
  firstSequence:number|null;
  lastSequence:number|null;
  firstOrigin:Span|null;
  lastOrigin:Span|null;
  fitsWindow:boolean;
}
export interface SourceJoint {
  category:Lane['category'];
  lanes:string[];
  fades:number;
  busy:number;
  firstSequence:number|null;
  lastSequence:number|null;
  firstOrigin:Span|null;
  lastOrigin:Span|null;
}
export interface JointInterval {
  from:number;
  until:number;
  lanes:string[];
  cues:[number,number];
  count:number;
  source:Span|null;
}
export interface CancelledSample {
  sequence:number;
  lane:string;
  from:number;
  until:number;
  plannedUntil:number;
}
export interface OverrunSample {
  sequence:number;
  lane:string;
  from:number;
  until:number;
  outside:number;
  spill:number;
}
export interface JointReport {
  format:'cue-joint/1';
  program:string;
  duration:number;
  window:JointWindow;
  capacity:number;
  status:'clean'|'violations'|'held';
  trusted:boolean;
  individuallyClear:boolean;
  concurrency:number;
  hazards:string[];
  lanes:LaneJoint[];
  sources:SourceJoint[];
  pauses:Pause[];
  cancelled:{count:number;total:number;samples:CancelledSample[];omitted:number};
  overrun:{count:number;total:number;spill:number;samples:OverrunSample[];omitted:number};
  intervals:JointInterval[];
  /** 超出直接输出上限时的紧凑区间表，行格式见 intervalLayout。 */
  laneOrder?:string[];
  intervalLayout?:string[];
  compactIntervals?:number[][];
  bounded?:boolean;
  omittedIntervals?:number;
  firstFrom?:number;
  lastUntil?:number;
  truncated?:boolean;
}

interface RawInterval {
  from:number;
  until:number;
  contributors:Set<number>;
}
interface SweepEvent {
  t:number;
  start:boolean;
  index:number;
}

const SAMPLE=8;
export const JOINT_REPORT_LIMIT=256*1024;
export const MAX_CAPACITY=64;

export function jointWindow(value:JointWindow|undefined,duration:number):JointWindow {
  if (!value) return {from:0,until:duration};
  const from=integer(value.from,0,duration);
  const until=integer(value.until,0,duration);
  if (until<=from) fail('joint-window','联合过渡窗口必须是非空区间');
  return {from,until};
}

/**
 * 排序后一次扫描，得到并发占用超过容量的最大连续区间。
 * 复杂度随提示数量增长，不按毫秒展开；首尾相接的区间会合并为最小连续区间。
 */
function sweep(fades:readonly Fade[],window:JointWindow,capacity:number):RawInterval[] {
  const events:SweepEvent[]=[];
  for (const [index,fade] of fades.entries()) {
    const from=Math.max(fade.at,window.from);
    const until=Math.min(fade.until,window.until);
    if (until<=from) continue;
    events.push({t:from,start:true,index});
    events.push({t:until,start:false,index});
  }
  events.sort((a,b)=>a.t-b.t);
  const active=new Set<number>();
  const out:RawInterval[]=[];
  let open:RawInterval|null=null;
  let cursor=0;
  while (cursor<events.length) {
    const t=events[cursor]!.t;
    let end=cursor;
    while (end<events.length && events[end]!.t===t) end++;
    for (let i=cursor;i<end;i++) if (!events[i]!.start) active.delete(events[i]!.index);
    const started:number[]=[];
    for (let i=cursor;i<end;i++) {
      const row=events[i]!;
      if (row.start) {
        active.add(row.index);
        started.push(row.index);
      }
    }
    const over=countLanes(active,fades)>capacity;
    if (!open && over) open={from:t,until:t,contributors:new Set(active)};
    else if (open && !over) {
      open.until=t;
      out.push(open);
      open=null;
    } else if (open) for (const index of started) open.contributors.add(index);
    cursor=end;
  }
  if (open) {
    open.until=events.at(-1)?.t ?? open.from;
    out.push(open);
  }
  return mergeAdjacent(out.filter(row=>row.until>row.from && row.contributors.size>0),fades);
}

/** 首尾相接且同属一处的超限段合并成最小连续区间，避免逐毫秒式碎片。 */
function mergeAdjacent(rows:RawInterval[],fades:readonly Fade[]):RawInterval[] {
  const out:RawInterval[]=[];
  for (const row of rows) {
    const last=out.at(-1);
    if (last && last.until===row.from && touches(last,row,fades)) {
      last.until=row.until;
      for (const index of row.contributors) last.contributors.add(index);
    } else out.push({...row,contributors:new Set(row.contributors)});
  }
  return out;
}

function touches(left:RawInterval,right:RawInterval,fades:readonly Fade[]):boolean {
  for (const a of left.contributors) {
    const end=fades[a]!;
    for (const b of right.contributors) {
      const start=fades[b]!;
      if (end.lane===start.lane && end.until===left.until && start.at===right.from &&
          end.epoch===start.epoch) return true;
    }
  }
  return false;
}

function countLanes(active:ReadonlySet<number>,fades:readonly Fade[]):number {
  if (!active.size) return 0;
  const seen=new Set<string>();
  for (const index of active) seen.add(fades[index]!.lane);
  return seen.size;
}

function summarize(raw:RawInterval,fades:readonly Fade[]):JointInterval {
  let minSequence=Infinity;
  let maxSequence=-Infinity;
  let sourceFrom=Infinity;
  let sourceUntil=-Infinity;
  const lanes=new Set<string>();
  for (const index of raw.contributors) {
    const fade=fades[index]!;
    minSequence=Math.min(minSequence,fade.sequence);
    maxSequence=Math.max(maxSequence,fade.sequence);
    sourceFrom=Math.min(sourceFrom,fade.origin.from);
    sourceUntil=Math.max(sourceUntil,fade.origin.until);
    lanes.add(fade.lane);
  }
  return {from:raw.from,until:raw.until,lanes:[...lanes].sort((a,b)=>a.localeCompare(b,'en')),
    cues:[minSequence,maxSequence],count:raw.contributors.size,
    source:{from:sourceFrom,until:sourceUntil}};
}

function edgeOf(fade:Fade,window:JointWindow):{outside:number;spill:number} {
  const early=Math.max(0,window.from-fade.at);
  const spill=Math.max(0,fade.until-window.until);
  return {outside:early+spill,spill};
}

function sourceSummary(lanes:readonly LaneJoint[]):SourceJoint[] {
  const byCategory=new Map<Lane['category'],SourceJoint>();
  for (const row of lanes) {
    if (!row.fades) continue;
    const current=byCategory.get(row.category);
    if (!current) {
      byCategory.set(row.category,{category:row.category,lanes:[row.lane],fades:row.fades,busy:row.busy,
        firstSequence:row.firstSequence,lastSequence:row.lastSequence,
        firstOrigin:row.firstOrigin && {...row.firstOrigin},lastOrigin:row.lastOrigin && {...row.lastOrigin}});
      continue;
    }
    current.lanes.push(row.lane);
    current.fades+=row.fades;
    current.busy+=row.busy;
    if (row.firstSequence!==null && (current.firstSequence===null || row.firstSequence<current.firstSequence)) {
      current.firstSequence=row.firstSequence;
      current.firstOrigin=row.firstOrigin && {...row.firstOrigin};
    }
    if (row.lastSequence!==null && (current.lastSequence===null || row.lastSequence>current.lastSequence)) {
      current.lastSequence=row.lastSequence;
      current.lastOrigin=row.lastOrigin && {...row.lastOrigin};
    }
  }
  return [...byCategory.values()].sort((a,b)=>a.category.localeCompare(b.category,'en'));
}

/**
 * 逐路各自在窗口内、合起来才会出现的同刻占用区间。
 *
 * 换场窗口是两路共享的有限资源：单独一路的渐变顺序执行，因此逐路审核都能通过；
 * 但灯光与伴奏若在窗口内同时渐变，合场占用会超过容量，只有在合在一起时才暴露。
 * 停台（pauses）、坏记录（hazards）与被停台正当取消的渐变（cancelled）分别计量：
 * 已取消的部分不参与占用；坏记录使结论转入待核查，但不抹掉已有线索。
 * 容量表示窗口内允许同时进行的渐变路数，默认一次只容一路完成换场。
 */
export function jointReview(
  chapter:ChapterReport,
  lanes:readonly Lane[],
  windowInput?:JointWindow,
  capacityInput?:number,
):JointReport {
  const window=jointWindow(windowInput,chapter.duration);
  const capacity=integer(capacityInput ?? 1,1,MAX_CAPACITY);
  const plan=fadePlan(chapter,lanes);
  const summaries:LaneJoint[]=lanes.map(l=>({lane:l.id,category:l.category,fades:0,busy:0,planned:0,
    cancelled:0,firstSequence:null,lastSequence:null,firstOrigin:null,lastOrigin:null,fitsWindow:true}));
  const byLane=new Map(summaries.map(row=>[row.lane,row]));

  let cancelledCount=0;
  let cancelledTotal=0;
  const cancelledSamples:CancelledSample[]=[];
  let overrunCount=0;
  let overrunTotal=0;
  let spillTotal=0;
  const overrunSamples:OverrunSample[]=[];

  for (const fade of plan.fades) {
    const summary=byLane.get(fade.lane);
    if (summary) {
      summary.fades++;
      summary.busy+=fade.until-fade.at;
      summary.planned+=fade.fade;
      summary.cancelled+=fade.plannedUntil-fade.until;
      if (summary.firstSequence===null) {
        summary.firstSequence=fade.sequence;
        summary.firstOrigin={...fade.origin};
      }
      summary.lastSequence=fade.sequence;
      summary.lastOrigin={...fade.origin};
    }
    if (fade.plannedUntil>fade.until) {
      cancelledCount++;
      cancelledTotal+=fade.plannedUntil-fade.until;
      if (cancelledSamples.length<SAMPLE) cancelledSamples.push({sequence:fade.sequence,lane:fade.lane,
        from:fade.at,until:fade.until,plannedUntil:fade.plannedUntil});
    }
    const edge=edgeOf(fade,window);
    if (edge.outside>0) {
      if (summary) summary.fitsWindow=false;
      overrunCount++;
      overrunTotal+=edge.outside;
      spillTotal+=edge.spill;
      if (overrunSamples.length<SAMPLE) overrunSamples.push({sequence:fade.sequence,lane:fade.lane,
        from:fade.at,until:fade.until,outside:edge.outside,spill:edge.spill});
    }
  }

  const intervals=sweep(plan.fades,window,capacity).map(raw=>summarize(raw,plan.fades));
  const held=chapter.hazards.length>0 || !chapter.ended;
  const violating=intervals.length>0 || overrunCount>0;
  return {
    format:'cue-joint/1',
    program:chapter.name,
    duration:chapter.duration,
    window,
    capacity,
    status:held?'held':violating?'violations':'clean',
    trusted:!held,
    individuallyClear:summaries.filter(row=>row.fades>0).every(row=>row.fitsWindow),
    concurrency:intervals.reduce((best,row)=>Math.max(best,row.count),0),
    hazards:[...chapter.hazards],
    lanes:summaries,
    sources:sourceSummary(summaries),
    pauses:plan.pauses.map(row=>({...row})),
    cancelled:{count:cancelledCount,total:cancelledTotal,samples:cancelledSamples,
      omitted:cancelledCount-cancelledSamples.length},
    overrun:{count:overrunCount,total:overrunTotal,spill:spillTotal,samples:overrunSamples,
      omitted:overrunCount-overrunSamples.length},
    intervals,
  };
}

function encoded(value:unknown):number {
  return Buffer.byteLength(JSON.stringify(value,null,2)+'\n');
}

function lean(report:JointReport):JointReport {
  return {...report,bounded:true,
    lanes:report.lanes.map(row=>({...row,firstOrigin:null,lastOrigin:null})),
    sources:report.sources.map(row=>({...row,firstOrigin:null,lastOrigin:null})),
    cancelled:{...report.cancelled,samples:[]},
    overrun:{...report.overrun,samples:[]},
    intervals:report.intervals.map(row=>({...row,source:null}))};
}

/**
 * 紧凑区间表采用差值编码：首行为绝对位置，其后各行记录相对上一行起点的偏移，
 * 以便在同样字节内保留更多最小连续违规区间。`intervalLayout` 说明每列含义。
 */
const LAYOUT=['deltaFrom','duration','laneIndexes','firstCue','lastCue','count'];

function unpack(report:JointReport):{laneOrder:string[];rows:number[][]} {
  if (report.compactIntervals) {
    return {laneOrder:report.laneOrder ?? [],rows:report.compactIntervals};
  }
  const laneOrder=[...new Set(report.intervals.flatMap(row=>row.lanes))].sort((a,b)=>a.localeCompare(b,'en'));
  const laneIndex=new Map(laneOrder.map((lane,index)=>[lane,index]));
  let previous=0;
  const rows=report.intervals.map(row=>{
    const delta=row.from-previous;
    previous=row.from;
    return [delta,row.until-row.from,
      ...row.lanes.map(lane=>laneIndex.get(lane)!),row.cues[0],row.cues[1],row.count];
  });
  return {laneOrder,rows};
}

function firstFrom(rows:number[][]):number|undefined {
  return rows[0]?.[0];
}

function lastUntil(rows:number[][]):number|undefined {
  const row=rows.at(-1);
  if (!row) return undefined;
  let from=0;
  for (const item of rows) from+=item[0]!;
  return from+row[1]!;
}

/**
 * 按 256 KiB 输出上限收束：先去掉重复出处与样本；仍超限时改用紧凑区间表，
 * 每一行都是原样的最小连续违规区间。只有连紧凑表也容纳不下时才截断，
 * 并明确给出截断标记、未展开数量与最后边界，保证结果可复核。
 * 同一个报告重复收束结果一致，不会因二次调用丢失区间。
 */
export function fitJoint(report:JointReport,limit=JOINT_REPORT_LIMIT):JointReport {
  if (encoded(report)<=limit) return report;
  const base=lean(report);
  if (encoded(base)<=limit) return base;
  const {laneOrder,rows:compact}=unpack(base);
  const packed:JointReport={...base,intervals:[],laneOrder,intervalLayout:LAYOUT,
    compactIntervals:compact,bounded:true,omittedIntervals:0};
  delete packed.truncated;
  delete packed.lastUntil;
  if (encoded(packed)<=limit) return packed;
  const rowsOf=(kept:number):JointReport=>{
    const rows=compact.slice(0,kept);
    return {...packed,compactIntervals:rows,lastUntil:lastUntil(rows),
      firstFrom:firstFrom(rows),omittedIntervals:compact.length-rows.length,truncated:true};
  };
  if (encoded(rowsOf(0))>limit) return rowsOf(0);
  let low=0;
  let high=compact.length;
  while (low<high) {
    const middle=Math.ceil((low+high)/2);
    if (encoded(rowsOf(middle))<=limit) low=middle;
    else high=middle-1;
  }
  return rowsOf(low);
}
