function deliver(report) {
  if (report) window.dispatchEvent(new CustomEvent('wb-rnp-report', {detail: report}));
}
async function readLatest() {
  deliver((await chrome.storage.local.get('report')).report);
}
window.addEventListener('wb-rnp-ready', readLatest);
document.querySelector('#cab')?.addEventListener('change', readLatest);
chrome.storage.onChanged.addListener(changes => deliver(changes.report?.newValue));
readLatest();
