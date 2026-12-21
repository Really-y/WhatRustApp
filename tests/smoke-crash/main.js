// The real app, except that its renderer is killed while the first page is being set
// up. That used to abort all of Electron: the page was loaded during crash handling.
const { app } = require('electron');
let killed = false;
app.on('web-contents-created', (_e, wc) => {
  const send = wc.debugger.sendCommand.bind(wc.debugger);
  wc.debugger.sendCommand = (method, params) => {
    const result = send(method, params);
    if (!killed) {
      killed = true;
      console.log('smoke: killing the renderer during', method);
      wc.forcefullyCrashRenderer();
    }
    return result;
  };
});
require('../../chromium-proto/main.js');
