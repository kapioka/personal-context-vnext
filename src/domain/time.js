import {instance} from '../instance-settings.js';

const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: instance.timeZone, year:'numeric', month:'2-digit', day:'2-digit',
  hour:'2-digit', minute:'2-digit', second:'2-digit', hourCycle:'h23'
});
function parts(at) {
  return Object.fromEntries(formatter.formatToParts(new Date(at)).filter(x=>x.type!=='literal').map(x=>[x.type,x.value]));
}
export function reviewDay(at) {
  const p=parts(at); return `${p.year}-${p.month}-${p.day}`;
}
function wallMs(at) {
  const p=parts(at);
  return Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);
}
// Derive the possible UTC offsets around the requested local date. If a wall
// time is skipped at a DST transition, abstain instead of guessing.
function scheduleInstant(day, time) {
  const wall=Date.parse(`${day}T${time}:00Z`);
  const offsets=new Set([-86400000,0,86400000].map(delta=>wallMs(wall+delta)-(wall+delta)));
  const matches=[...offsets].map(offset=>wall-offset).filter(at=>wallMs(at)===wall).sort((a,b)=>a-b);
  return matches[0]??null;
}
export function expectedReview(at) {
  if(!instance.reviewLocalTime) return null;
  let day=reviewDay(at), scheduled=scheduleInstant(day,instance.reviewLocalTime);
  if(scheduled===null) return null;
  if(Date.parse(at)<scheduled+2*3600000) {
    day=new Date(Date.parse(day+'T00:00:00Z')-86400000).toISOString().slice(0,10);
    scheduled=scheduleInstant(day,instance.reviewLocalTime);
  }
  return scheduled===null?null:{day,at:new Date(scheduled).toISOString()};
}
