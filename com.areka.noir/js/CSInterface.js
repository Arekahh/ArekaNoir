function CSInterface() {}

CSInterface.prototype.getSystemPath = function (pathType) {
  var p = window.__adobe_cep__.getSystemPath(pathType);
  try { return decodeURI(p); } catch (e) { return p; }
};

CSInterface.prototype.evalScript = function (script, callback) {
  if (typeof callback !== 'function') callback = function () {};
  window.__adobe_cep__.evalScript(script, callback);
};

CSInterface.prototype.addEventListener = function (type, listener) {
  window.__adobe_cep__.addEventListener(type, listener);
};

CSInterface.prototype.removeEventListener = function (type, listener) {
  window.__adobe_cep__.removeEventListener(type, listener);
};
