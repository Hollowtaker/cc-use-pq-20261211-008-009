import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fitStaged, jointFor, sliceTimes, staged } from '../src/desk/joint-review.js';
import { venue } from '../src/desk/venue.js';
import { JOINT_REPORT_LIMIT, fitJoint, fadePlan, jointReview, plannedLevel } from '../src/score/joint.js';
import { simulate } from '../src/score/timeline.js';
import { score, read, venueInput, wire } from './fixtures.js';

test('两路各自在窗口内，合起来才显示同刻占用区间',()=>{
  const r=read(wire(score()));
  const review=jointReview(r.chapters[0]!,r.show!.lanes);
  assert.equal(review.individuallyClear,true);
  assert.equal(review.status,'violations');
  assert.deepEqual(review.intervals,[{from:100,until:400,lanes:['front','music'],cues:[3,4],
    count:2,source:{from:273,until:491}}]);
  assert.equal(review.concurrency,2);
  assert.deepEqual(review.pauses,[{sequence:5,from:400,until:900}]);
  assert.equal(review.cancelled.count,2);
  assert.ok(review.cancelled.samples.every(row=>row.plannedUntil>row.until));
  // 分开审核两路没有任何一路越界，只有合起来才超容量
  assert.deepEqual(review.lanes.map(row=>[row.lane,row.fitsWindow]),[['front',true],['music',true]]);
});

test('停台取消的片段不算占用，坏记录转入待核查',()=>{
  const r=read(wire(score()));
  const held={...r.chapters[0]!,hazards:['media-gap']};
  const review=jointReview(held,r.show!.lanes);
  assert.equal(review.status,'held');
  assert.equal(review.trusted,false);
  assert.ok(review.hazards.includes('media-gap'));
  // 坏记录不抹掉已能看到的合场区间
  assert.equal(review.intervals.length,1);
  const cancelled=jointReview({...held,hazards:[]},r.show!.lanes).cancelled;
  assert.deepEqual(cancelled.samples.map(row=>[row.sequence,row.until]),
    [[3,400],[4,400]]);
});

test('窗口外溢与容量可以按场地换场约束校准',()=>{
  const r=read(wire(score()));
  const narrow=jointReview(r.chapters[0]!,r.show!.lanes,{from:0,until:300});
  assert.equal(narrow.status,'violations');
  assert.ok(narrow.overrun.total>0);
  assert.equal(narrow.individuallyClear,false);
  const wide=jointReview(r.chapters[0]!,r.show!.lanes,{from:0,until:3000},2);
  assert.equal(wide.status,'clean');
  assert.equal(wide.concurrency,0);
  assert.throws(()=>jointReview(r.chapters[0]!,r.show!.lanes,{from:0,until:3000},0),/越界|range/);
  assert.throws(()=>jointReview(r.chapters[0]!,r.show!.lanes,{from:0,until:0}),/窗口|joint-window/);
});

test('逐路回放与联合展开在每个毫秒都一致',()=>{
  const r=read(wire(score()));
  const chapter=r.chapters[0]!;
  const plan=fadePlan(chapter,r.show!.lanes);
  for (let at=0;at<=chapter.duration;at++) {
    const played=simulate(r.show!.lanes,chapter,at);
    for (const lane of r.show!.lanes) {
      const want=played.output.find(row=>row.lane===lane.id)!.level;
      assert.equal(plannedLevel(plan,lane,at),want,`${lane.id}@${at}`);
    }
  }
});

test('同一时间片逐路确认后给出与核对一致的可交台预览',()=>{
  const r=read(wire(score()));
  const room=venue(venueInput);
  const check=jointFor(r,'opening',room);
  assert.equal(check.handoffEligible,false);
  assert.ok(check.reasons.includes('joint-overlap'));
  const stagedCheck=staged(r,'opening',room);
  assert.deepEqual(stagedCheck.times,sliceTimes(r.chapters[0]!));
  assert.equal(stagedCheck.agrees,true);
  assert.equal(stagedCheck.handoffEligible,false);
  for (const slice of stagedCheck.slices) {
    for (const row of slice.lanes) assert.equal(row.planned,row.played,`${row.lane}@${slice.at}`);
  }
  const clean=jointFor(r,'finale',room);
  assert.equal(clean.report.status,'clean');
  assert.equal(clean.handoffEligible,true);
});

test('2000 个错开提示穿过真实停台时仍在 256 KiB 内保留最小连续违规区间',()=>{
  const lanes=[{id:'front',category:'light',safe:30},{id:'music',category:'audio',safe:0}] as const;
  const actions=[];
  for (let i=0;i<2000;i++) {
    const at=i*1700;
    actions.push({event:{kind:'cue' as const,program:'long',sequence:i*2+1,at,lane:'front' as const,
      level:500,fade:1000},origin:{from:at,until:at+10}});
    actions.push({event:{kind:'cue' as const,program:'long',sequence:i*2+2,at:at+500,lane:'music' as const,
      level:500,fade:1000},origin:{from:at+20,until:at+30}});
    if (i===777) {
      actions.push({event:{kind:'hold' as const,program:'long',sequence:9000,at:at+600,reason:'换场'},
        origin:{from:at+40,until:at+41}});
      actions.push({event:{kind:'release' as const,program:'long',sequence:9001,at:at+700},
        origin:{from:at+42,until:at+43}});
    }
  }
  actions.sort((a,b)=>a.event.at-b.event.at);
  const chapter={name:'long',duration:3_600_000,programDigest:null,started:{from:0,until:1},
    ended:{from:2,until:3},firstSequence:1,lastSequence:99_999,actions,review:null,hazards:[]};
  const started=Date.now();
  const review=jointReview(chapter,[...lanes]);
  const output=fitJoint(review);
  assert.ok(Date.now()-started<2000,'按事件扫描而非按毫秒展开');
  assert.equal(review.intervals.length,2000);
  assert.equal(review.pauses.length,1);
  const bytes=Buffer.byteLength(JSON.stringify(output,null,2)+'\n');
  assert.ok(bytes<=JOINT_REPORT_LIMIT,`输出 ${bytes} 字节超过 256 KiB`);
  const rows=output.compactIntervals!;
  assert.equal(output.intervalLayout![0],'deltaFrom');
  assert.equal(rows.length,review.intervals.length);
  const laneOrder=output.laneOrder!;
  let from=0;
  const restored=rows.map(row=>{
    from+=row[0]!;
    const lanes=row.slice(2,-3).map(index=>laneOrder[index]!);
    return {from,until:from+row[1]!,lanes,cues:[row.at(-3)!,row.at(-2)!],count:row.at(-1)!};
  });
  for (const [index,row] of restored.entries()) {
    assert.ok(row.from>=500,'区间在提示生效后才开始');
    assert.ok(row.until-row.from>=100,'每个连续违规区间至少覆盖一次合场占用');
    assert.ok(row.until-row.from<=500,'区间不会跨过两路的同刻占用');
    assert.equal(row.from,review.intervals[index]!.from);
  }
  assert.equal(output.omittedIntervals,0);
  const plain=review.intervals.map(({source:_source,...row})=>row);
  assert.deepEqual(restored[0],plain[0]);
  assert.deepEqual(restored.at(-1),plain.at(-1));
});

test('2000 次错开提示的现场确认也收在 256 KiB 内',()=>{
  const lanes=[{id:'front',category:'light' as const,safe:30},
    {id:'music',category:'audio' as const,safe:0}];
  const actions=[];
  for (let i=0;i<2000;i++) {
    actions.push({event:{kind:'cue' as const,program:'long',sequence:i+1,at:i*25,
      lane:(i%2?'music':'front') as 'music'|'front',level:500,fade:400},origin:{from:i,until:i+1}});
  }
  actions.sort((a,b)=>a.event.at-b.event.at);
  const report={
    medium:{bytes:1,frames:1,faults:[],sha256:'a'.repeat(64)},
    show:{kind:'open' as const,sequence:1,show:'highland',revision:1,mode:'performance' as const,lanes},
    complete:true,operator:'z',expectedSequence:9,duplicates:0,missing:[],issues:[],
    chapters:[{name:'long',duration:60_000,programDigest:'d',started:{from:0,until:1},ended:{from:2,until:3},
      firstSequence:1,lastSequence:9999,actions,
      review:{event:{kind:'check' as const,sequence:9998,program:'long',reviewer:'li',digest:'d'},
        origin:{from:5,until:6}},hazards:[]}],
  };
  const check=staged(report,'long',venue(venueInput));
  assert.equal(check.slices.length,2001);
  assert.equal(check.agrees,true);
  const fitted=fitStaged(check);
  const bytes=Buffer.byteLength(JSON.stringify(fitted,null,2)+'\n');
  assert.ok(bytes<=JOINT_REPORT_LIMIT,`现场确认 ${bytes} 字节超过 256 KiB`);
  assert.ok('mismatches' in fitted,'超限时改用紧凑逐路表');
  if ('mismatches' in fitted) {
    assert.equal(fitted.slices,check.slices.length);
    assert.equal(fitted.times.length,check.slices.length);
    assert.deepEqual(fitted.times.slice(0,3),[0,25,50]);
    assert.deepEqual(fitted.mismatches,[]);
    // 每 25 ms 一个提示、渐变 400 ms，两路必然同刻，合场只留一个最小连续区间
    assert.equal(fitted.joint.status,'violations');
    assert.ok(fitted.joint.omittedIntervals===0||fitted.joint.truncated===undefined);
  }
});
