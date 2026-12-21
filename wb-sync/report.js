const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
const iso = date => date.split('.').reverse().join('-');
function readNumber(cell) {
  const value = cell?.innerText.trim().split('\n')[0].replace(/[\s%]/g,'').replace(',','.');
  return value && /^\d+(\.\d+)?$/.test(value) ? Number(value) : null;
}
async function collectReport() {
  let table;
  for (let i=0; i<60; i++) {
    table = [...document.querySelectorAll('table')].find(t=>t.innerText.includes('Показы') && t.innerText.includes('WB:'));
    if (table) break;
    await pause(1000);
  }
  if (!table) return;
  const period = () => [...document.querySelectorAll('input')].find(e=>/^\d{2}\.\d{2}\.\d{4} - /.test(e.value))?.value;
  const current = period();
  if (!current) return;
  const [start,end] = current.split(' - ').map(iso);
  if (Date.parse(end)-Date.parse(start) !== 6*86400000) return;
  const headings = [...table.rows[0].cells].map(c=>c.innerText.trim());
  const views = headings.indexOf('Показы'), ctr = headings.indexOf('CTR');
  if (views < 0 || ctr < 0) return;
  const total = [...table.rows].find(row=>row.innerText.includes('Итого по товарам'));
  const expected = readNumber(total?.cells[views]);
  if (!expected) return;
  const container = table.parentElement;
  const products = new Map();
  container.scrollTop = 0;
  for (let step=0; step<150; step++) {
    await pause(650);
    if (!table.isConnected || current !== period()) return;
    for (const row of table.rows) {
      const id = row.cells[0]?.innerText.match(/WB:\s*(\d+)/)?.[1];
      if (!id) continue;
      const count = readNumber(row.cells[views]);
      const rate = readNumber(row.cells[ctr]);
      if (count !== null && rate !== null) products.set(id,[id,count,rate]);
    }
    if (container.scrollTop + container.clientHeight >= container.scrollHeight - 1) {
      const more = [...table.querySelectorAll('button')].find(button=>button.innerText.trim()==='Показать ещё товары');
      if (!more) break;
      const height = container.scrollHeight;
      more.click();
      for (let retry=0; retry<15 && container.scrollHeight <= height; retry++) await pause(1000);
      if (container.scrollHeight <= height) return;
      continue;
    }
    container.scrollTop += Math.max(100,Math.floor(container.clientHeight * 0.65));
  }
  const rows = [...products.values()];
  const sum = rows.reduce((sum,row)=>sum+row[1],0);
  if (sum !== expected) {
    const warning = document.createElement('p');
    warning.textContent = 'РНП · прочитано товаров: ' + rows.length + ', показов: ' + sum + ' из ' + expected;
    container.before(warning);
    return;
  }
  return {rows,start,end,time:Date.now()};
}
async function run() {
  if (!await chrome.runtime.sendMessage({type:'ready'})) return;
  const report = await collectReport().catch(()=>null);
  chrome.runtime.sendMessage({type:'result',report});
}
run();
