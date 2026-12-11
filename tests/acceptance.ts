import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, framedDamage, score, venueInput, wire } from './fixtures.js';

const dir=await mkdtemp(join(tmpdir(),'tour-open-accept-'));
try {
  const room=join(dir,'hall.json');
  const healthy=join(dir,'healthy.tcd');
  const damaged=join(dir,'damaged.tcd');
  const packet=join(dir,'old.json');
  const finale=join(dir,'finale.json');
  const eventLog=join(dir,'original.jsonl');
  const rehearsal=join(dir,'rehearsal.tcd');
  const source=score();
  await writeFile(room,JSON.stringify(venueInput));
  await writeFile(eventLog,source.map(r=>JSON.stringify(r)).join('\n')+'\n');
  await writeFile(damaged,framedDamage(source,2));
  await writeFile(rehearsal,wire(score('rehearsal')));
  cli(['encode',eventLog,healthy]);
  const split=cli(['inspect',damaged,'--chunk','1']);
  const whole=cli(['inspect',damaged,'--chunk','4096']);
  assert.deepEqual(split,whole);
  const held=cli(['issue',damaged,room,'opening',packet],1);
  assert.equal(held.code,'handoff-blocked');
  assert.equal(cli(['issue',rehearsal,room,'opening',packet],1).code,'handoff-blocked');
  const normal=cli(['issue',healthy,room,'opening',packet]);
  const good=cli(['issue',damaged,room,'finale',finale]);
  assert.equal(cli(['verify',healthy,room,packet]).digest,normal.digest);
  assert.equal(cli(['verify',damaged,room,finale]).digest,good.digest);
  assert.equal(cli(['verify',damaged,room,packet],1).code,'source-changed');
  const preview=cli(['preview',damaged,room,'opening','--at','250']);
  assert.equal(preview.status,'held');
  assert.ok(preview.sockets.every((row:{level:number})=>row.level===0));
  // 联合过渡：单独一路都能通过，合起来在共享换场窗口内才暴露
  const joint=cli(['joint',healthy,room,'opening']);
  assert.equal(joint.report.status,'violations');
  assert.equal(joint.report.individuallyClear,true);
  assert.equal(joint.handoffEligible,false);
  assert.deepEqual(joint.report.intervals[0].lanes,['front','music']);
  const roomy=cli(['joint',healthy,room,'opening','--capacity','2']);
  assert.equal(roomy.report.status,'clean');
  assert.equal(roomy.handoffEligible,true);
  const stage=cli(['stage',damaged,room,'opening']);
  assert.equal(stage.agrees,true);
  assert.equal(stage.handoffEligible,false);
  assert.ok(stage.reasons.includes('media-gap'),'坏节目仍是待核查状态');
  console.log(JSON.stringify({verified:true,healthyProgram:normal.program,unaffectedProgram:good.program,
    affectedProgram:'opening',blocked:held.code,jointStatus:joint.report.status,
    jointSlices:stage.slices.length,checks:'original-replay-damage-isolation-and-joint-window'}));
} finally {
  await rm(dir,{recursive:true,force:true});
}
