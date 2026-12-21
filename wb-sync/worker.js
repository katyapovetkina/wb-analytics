const url = 'https://seller.wildberries.ru/content-analytics/interactive-report/main';
const day = () => new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow'}).format(new Date());
function status(text, title) {
  chrome.action.setBadgeText({text});
  chrome.action.setTitle({title});
}
async function collect(force = false) {
  const {report, pending} = await chrome.storage.local.get(['report','pending']);
  if (pending || (!force && report?.end === day())) return;
  const tab = await chrome.tabs.create({url, active:false});
  await chrome.storage.local.set({pending:tab.id});
  chrome.alarms.create('timeout',{delayInMinutes:5});
  status('…','Читаю воронку ВБ');
}
async function finish(id, report) {
  const {pending} = await chrome.storage.local.get('pending');
  if (pending !== id || id == null) return;
  await chrome.storage.local.remove('pending');
  await chrome.alarms.clear('timeout');
  if (report?.end === day() && report.rows.length) {
    await chrome.storage.local.set({report});
    status('OK','ВБ · ' + report.end + ' · товаров: ' + report.rows.length);
    await chrome.tabs.remove(id).catch(()=>{});
  } else {
    status('!','Проверьте вход в ВБ, период 7 дней и фильтры. Нажмите для повтора.');
  }
}
chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if (!sender.url?.startsWith(url) || !sender.tab) return;
  const id = sender.tab.id;
  if (message.type === 'ready') {
    chrome.storage.local.get('pending').then(({pending})=>respond(pending === id));
    return true;
  }
  if (message.type === 'result') finish(id,message.report);
});
async function start() {
  await chrome.storage.local.remove('pending');
  await chrome.alarms.create('daily',{periodInMinutes:180});
  await collect();
}
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);
chrome.action.onClicked.addListener(()=>collect(true));
chrome.alarms.onAlarm.addListener(async alarm=>{
  if (alarm.name === 'daily') await collect();
  if (alarm.name === 'timeout') await finish((await chrome.storage.local.get('pending')).pending);
});
