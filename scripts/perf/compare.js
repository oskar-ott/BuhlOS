const fs=require('fs');
for (const k of ['field-mobile','office-desktop','office-mobile']) {
  const b=JSON.parse(fs.readFileSync(`journeys-base-${k}.json`)), n=JSON.parse(fs.readFileSync(`journeys-new-${k}.json`));
  console.log(`\n## ${k} (runs ${b.runs?.length||b.raw?.length} / ${n.runs?.length||n.raw?.length})`);
  b.summary.forEach((s,i)=>{const t=n.summary[i];console.log(`| ${s.step} | ${s.usable_med} (${s.usable_min}–${s.usable_max}) / ${s.settled_med} | ${t.usable_med} (${t.usable_min}–${t.usable_max}) / ${t.settled_med} |`)});
}
for (const k of ['field','admin']) { console.log('\n## server',k);
  const rd=f=>fs.readFileSync(f,'utf8').trim().split('\n').map(JSON.parse);
  const b=rd(`base-server-${k}.jsonl`), n=rd(`new-server-${k}.jsonl`);
  b.forEach((s,i)=>{const t=n[i];console.log(`| ${s.path} | ${s.total_med} (${s.total_min}–${s.total_max}) | ${s.list} / ${s.get} | ${t.total_med} (${t.total_min}–${t.total_max}) | ${t.list} / ${t.get} |`)});
}
