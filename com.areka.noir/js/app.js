(function () {
  'use strict';
  var tabs = { grade: ['swGrade', 'ng'], mask: ['swMask', 'mt'], tools: ['swTools', 'tl'], subs: ['swSubs', 'sb'], sep: ['swSep', 'sp'] };
  function show(name) {
    for (var k in tabs) {
      var on = k === name;
      document.getElementById(tabs[k][0]).setAttribute('aria-selected', String(on));
      document.getElementById(tabs[k][1]).hidden = !on;
    }
    document.getElementById('mt-device').hidden = name !== 'mask' && name !== 'sep';
    try { localStorage.setItem('areka.tab', name); } catch (e) {}
    if (name === 'mask' || name === 'sep') document.dispatchEvent(new Event('areka:mask'));   // SAM starts when first needed
  }
  window.ArekaShow = show;
  for (var k in tabs) (function (name) {
    document.getElementById(tabs[name][0]).addEventListener('click', function () { show(name); });
  })(k);
  var last = 'grade';
  try { last = localStorage.getItem('areka.tab') || last; } catch (e) {}
  show(tabs[last] ? last : 'grade');
})();
