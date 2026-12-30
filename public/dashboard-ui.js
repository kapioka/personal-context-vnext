// Shared outline treatment for navigation, source rows and disclosure controls.
const paths={home:'m3 10 9-7 9 7v11h-6v-7H9v7H3Z',list:'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',book:'M12 5v16M12 5C8 2 4 3 2 4v16c4-1 7-1 10 1 3-2 6-2 10-1V4c-4-1-7-2-10 1Z',history:'M3 4v6h6M3 10a9 9 0 1 1 1 8M12 7v5l4 2',document:'M14 2H5v20h14V7ZM14 2v6h5M8 12h8M8 16h8',bulb:'M9 18h6M10 22h4M8 15c-5-6-1-12 4-12s9 6 4 12l-1 3H9Z',task:'M3 3h18v18H3ZM7 12l3 3 7-7',search:'M21 21l-6-6M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',arrow:'M4 12h16m-7-7 7 7-7 7',back:'m15 4-8 8 8 8',chevron:'m8 4 8 8-8 8',down:'m5 9 7 7 7-7',settings:'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM10 2h4l1 3 3 1 3-1 2 4-2 2v3l2 2-2 4-3-1-3 1-1 3h-4l-1-3-3-1-3 1-2-4 2-2v-3L1 9l2-4 3 1 3-1Z'};
export function icon(name) {
 const node=document.createElementNS('http://www.w3.org/2000/svg','svg');node.setAttribute('viewBox','0 0 24 24');node.setAttribute('aria-hidden','true');node.classList.add('ui-icon');
 const path=document.createElementNS(node.namespaceURI,'path');path.setAttribute('d',paths[name]??paths.document);node.append(path);return node;
}
export function decorateInsightJudgment(box) {
 const select=box.querySelector('select[aria-label="気づきの判断"]');if(!select)return;
 box.classList.add('judgment-editor');
 const explanation=document.createElement('details');explanation.className='judgment-explanation';const explanationHead=document.createElement('summary');explanationHead.textContent='判断と保存について';explanation.append(explanationHead);
 for(const note of [...box.children].filter(n=>n.tagName==='P'&&(n.textContent.includes('未判断と保留')||n.textContent.includes('「試した」'))))explanation.append(note);
 const label=document.createElement('h3');label.className='judgment-title';label.textContent='判断';
 const pending=document.createElement('span');pending.className='tag judgment-unsaved';pending.textContent='未保存';pending.hidden=true;label.append(pending);
 box.addEventListener('input',()=>{pending.hidden=false;});box.addEventListener('change',()=>{pending.hidden=false;});
 const group=document.createElement('fieldset');group.className='judgment-options';
 const legend=document.createElement('legend');legend.textContent='気づきの判断';legend.className='sr-only';group.append(legend);
 for(const [value,text] of [['accept','検討を進める'],['dismiss','今は見送る'],['defer','保留する']]) {
  const row=document.createElement('label'),radio=document.createElement('input');radio.type='radio';radio.name='insight-decision';radio.value=value;
  const span=document.createElement('span');span.textContent=text;row.append(radio,span);group.append(row);
  radio.addEventListener('change',()=>{select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));});
 }
 select.before(label,group);
 const more=document.createElement('details');more.className='judgment-more';const summary=document.createElement('summary');summary.textContent='その他の判断';more.append(summary);select.before(more);more.append(select);
 select.addEventListener('change',()=>{for(const radio of group.querySelectorAll('input'))radio.checked=radio.value===select.value;});
 const reason=box.querySelector('textarea');if(reason){const heading=document.createElement('label');heading.className='judgment-reason-label';heading.textContent='判断の理由';heading.htmlFor='insight-reason';reason.id='insight-reason';reason.before(heading);}
 const history=[...box.querySelectorAll('.owner-review-history')];
 const disclosure=document.createElement('details');disclosure.className='judgment-history';const head=document.createElement('summary');head.textContent='確認・変更の履歴';disclosure.append(head);
 if(!history.length){const p=document.createElement('p');p.textContent='保存された判断はまだありません。';disclosure.append(p);}else disclosure.append(...history);
 box.append(disclosure);
 box.append(more);
 const save=[...box.querySelectorAll('button')].find(b=>b.textContent==='判断を保存');
 if(save){const footer=document.createElement('div');footer.className='judgment-save';footer.append(save);save.classList.add('primary');
  const note=document.createElement('p');note.textContent='保存後も元の提案と理由は履歴に残ります。';footer.append(note);
  box.append(footer);
 }
 const hint=document.createElement('p');hint.className='judgment-hint';hint.textContent='「検討を進める」は、内容の確定や技術採用を意味しません。';group.after(hint);
 box.append(explanation);
}
