import type { IntakeReport } from '../reel/intake.js';
import type { Lane } from '../score/event.js';
import {
  type JointReport, type JointWindow, JOINT_REPORT_LIMIT, fadePlan, fitJoint, heldAt,
  jointReview, plannedLevel,
} from '../score/joint.js';
import { type ChapterReport, simulate } from '../score/timeline.js';
import { fail, integer } from '../score/value.js';
import { chapterOf } from './handoff.js';
import { projectVenue, readiness, type Venue } from './venue.js';

export interface JointCheck {
  venue:string;
  revision:number;
  report:JointReport;
  laneState:'ready'|'rehearsal'|'held';
  /** 联合复核通过、单路都在窗口内且场地可交台时，才能据此出件。 */
  handoffEligible:boolean;
  reasons:string[];
}

export function jointFor(
  report:IntakeReport,
  program:string,
  sheet:Venue,
  window?:JointWindow,
  capacity?:number,
):JointCheck {
  if (!report.show) fail('show','采集卷没有正式开场');
  const chapter=chapterOf(report,program);
  const joint=fitJoint(jointReview(chapter,report.show.lanes,window,capacity));
  const lane=readiness(report,chapter,sheet);
  const reasons=[...joint.hazards];
  if (joint.status==='violations') reasons.push('joint-overlap');
  if (!joint.individuallyClear) reasons.push('lane-outside-window');
  reasons.push(...lane.reasons.filter(r=>!reasons.includes(r)));
  return {venue:sheet.venue,revision:sheet.revision,report:joint,laneState:lane.state,
    handoffEligible:joint.status==='clean' && joint.individuallyClear && lane.state==='ready',reasons};
}

export interface SliceLane {
  lane:string;
  category:Lane['category'];
  planned:number;
  played:number;
  socket:string|null;
  agreed:boolean;
  muted:boolean;
}
export interface Slice {
  at:number;
  paused:boolean;
  hold:number|null;
  lanes:SliceLane[];
  sockets:{socket:string;level:number}[];
  agrees:boolean;
}
export interface Staged {
  program:string;
  venue:string;
  revision:number;
  window:JointWindow;
  capacity:number;
  times:number[];
  slices:Slice[];
  agrees:boolean;
  handoffEligible:boolean;
  reasons:string[];
  joint:JointReport;
}

/** 默认时间片：所有提示、停台与恢复的起点，保证两路在同一时间片逐路核对。 */
export function sliceTimes(chapter:ChapterReport):number[] {
  const marks=new Set<number>([0,chapter.duration]);
  for (const {event:row} of chapter.actions) marks.add(row.at ?? 0);
  return [...marks].filter(at=>at>=0 && at<=chapter.duration).sort((a,b)=>a-b);
}

/**
 * 现场按同一时间片逐路确认：计划值来自联合复核的渐变展开，
 * 播放值来自现场模拟，出端值来自场地投影；一致时才给出可交台结论。
 */
export function staged(
  report:IntakeReport,
  program:string,
  sheet:Venue,
  times?:readonly number[],
  window?:JointWindow,
  capacity?:number,
):Staged {
  if (!report.show) fail('show','采集卷没有正式开场');
  const chapter=chapterOf(report,program);
  const shown=report.show;
  const plan=fadePlan(chapter,shown.lanes);
  const joint=fitJoint(jointReview(chapter,shown.lanes,window,capacity));
  const chosen=times?.length?times:sliceTimes(chapter);
  if (chosen.length>4096) fail('slice-limit','时间片数量无效');
  const sorted=[...new Set(chosen)].sort((a,b)=>a-b);
  const used=shown.lanes.filter(lane=>chapterUses(chapter,lane.id));
  const laneCheck=readiness(report,chapter,sheet);
  const socketOf=new Map(laneCheck.assignments.map(row=>[row.lane,row.socket]));
  const muted=joint.status==='held';
  const live=laneCheck.state!=='held';
  const slices:Slice[]=sorted.map(at=>{
    integer(at,0,chapter.duration);
    const played=simulate(shown.lanes,chapter,at);
    const preview=projectVenue(report,chapter,sheet,at);
    const byLane=new Map(played.output.map(row=>[row.lane,row.level]));
    const bySocket=new Map(preview.sockets.map(row=>[row.socket,row.level]));
    const lanes=used.map(lane=>{
      const planned=muted?lane.safe:plannedLevel(plan,lane,at);
      const actual=byLane.get(lane.id) ?? lane.safe;
      const socket=socketOf.get(lane.id) ?? null;
      const socketLevel=socket&&live?bySocket.get(socket):undefined;
      const agreed=planned===actual && (socketLevel===undefined || socketLevel===actual);
      return {lane:lane.id,category:lane.category,planned,played:actual,
        socket,agreed,muted};
    });
    return {at,paused:played.onHold,hold:heldAt(plan,at)?.sequence ?? null,lanes,
      sockets:preview.sockets,agrees:lanes.every(row=>row.agreed)};
  });
  const agrees=slices.every(row=>row.agrees);
  const reasons=[...joint.hazards];
  if (!agrees) reasons.push('slice-mismatch');
  if (joint.status==='violations') reasons.push('joint-overlap');
  if (!joint.individuallyClear) reasons.push('lane-outside-window');
  for (const reason of laneCheck.reasons) if (!reasons.includes(reason)) reasons.push(reason);
  const eligible=agrees && joint.status==='clean' && joint.individuallyClear && laneCheck.state==='ready';
  return {program,venue:sheet.venue,revision:sheet.revision,window:joint.window,capacity:joint.capacity,
    times:sorted,slices,agrees,handoffEligible:eligible,reasons,joint};
}

export interface CompactLane {
  lane:string;
  category:Lane['category'];
  socket:string|null;
  muted:boolean;
}
export interface SliceMismatch {
  at:number;
  lane:string;
  planned:number;
  played:number;
}
/**
 * 紧凑逐路表：时间、停台序号按列存储；只有对不上的通道单列在 `mismatches`，
 * 其余时间片均已逐路一致，可由回放重建。这样 2000 次错开提示仍能完整留档。
 */
export interface CompactStaged {
  program:string;
  venue:string;
  revision:number;
  window:JointWindow;
  capacity:number;
  lanes:CompactLane[];
  slices:number;
  times:number[];
  hold:number[];
  paused:number[];
  mismatches:SliceMismatch[];
  agrees:boolean;
  handoffEligible:boolean;
  reasons:string[];
  joint:JointReport;
}

/** 现场确认结果也按 256 KiB 收束：先去掉可再生副本，再改用紧凑逐路表。 */
export function fitStaged(result:Staged,limit=JOINT_REPORT_LIMIT):Staged|CompactStaged {
  if (Buffer.byteLength(JSON.stringify(result,null,2)+'\n')<=limit) return result;
  const lean:Staged={...result,slices:result.slices.map(row=>({...row,sockets:[]})),
    joint:fitJoint(result.joint,Math.max(1024,Math.floor(limit/4)))};
  if (Buffer.byteLength(JSON.stringify(lean,null,2)+'\n')<=limit) return lean;
  const lanes:CompactLane[]=[];
  const seen=new Set<string>();
  for (const slice of result.slices) {
    for (const row of slice.lanes) {
      if (seen.has(row.lane)) continue;
      seen.add(row.lane);
      lanes.push({lane:row.lane,category:row.category,socket:row.socket,muted:row.muted});
    }
  }
  const paused:number[]=[];
  const mismatches:SliceMismatch[]=[];
  for (const [index,slice] of result.slices.entries()) {
    if (slice.paused) paused.push(index);
    for (const row of slice.lanes) {
      if (!row.agreed) mismatches.push({at:slice.at,lane:row.lane,planned:row.planned,played:row.played});
    }
  }
  const frame:CompactStaged={program:result.program,venue:result.venue,revision:result.revision,
    window:result.window,capacity:result.capacity,lanes,slices:result.slices.length,
    times:result.times,hold:result.slices.map(slice=>slice.hold ?? -1),paused,mismatches,
    agrees:result.agrees,handoffEligible:result.handoffEligible,reasons:result.reasons,
    joint:result.joint};
  const shell:CompactStaged={...frame,joint:{...frame.joint,intervals:[],lanes:[],sources:[],
    pauses:[],compactIntervals:[],omittedIntervals:0,bounded:false,
    cancelled:{...frame.joint.cancelled,samples:[]},
    overrun:{...frame.joint.overrun,samples:[]}}};
  let budget=limit-Buffer.byteLength(JSON.stringify(shell,null,2)+'\n')-2048;
  let shaped:CompactStaged={...frame,joint:fitJoint(frame.joint,Math.max(8192,budget))};
  // 精排：以实测字节为准逐步收紧联合复核的预算，直到整体落界。
  for (let attempt=0;attempt<16;attempt++) {
    const size=Buffer.byteLength(JSON.stringify(shaped,null,2)+'\n');
    if (size<=limit) return shaped;
    budget-=size-limit;
    if (budget<=8192) break;
    shaped={...frame,joint:fitJoint(frame.joint,budget)};
  }
  return shaped;
}

function chapterUses(chapter:ChapterReport,lane:string):boolean {
  return chapter.actions.some(row=>row.event.kind==='cue' && row.event.lane===lane);
}
