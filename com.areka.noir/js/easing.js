// Easing library shared by every curve tool (value graph, zoom, shake decay, beat pulses, speed ramp).
// An easing is f(t) on [0,1] -> progress; Back/Elastic may overshoot. Direction: in, out, inout.
(function () {
  'use strict';
  var PI = Math.PI;
  var base = {   // "in" forms
    sine: function (t) { return 1 - Math.cos(t * PI / 2); },
    quad: function (t) { return t * t; },
    cubic: function (t) { return t * t * t; },
    quart: function (t) { return t * t * t * t; },
    quint: function (t) { return t * t * t * t * t; },
    expo: function (t) { return t === 0 ? 0 : Math.pow(2, 10 * t - 10) - 0.0009765625 * (1 - t); },
    circ: function (t) { return 1 - Math.sqrt(1 - t * t); },
    back: function (t, p) { var c1 = 1.70158 * p.overshoot, c3 = c1 + 1; return c3 * t * t * t - c1 * t * t; },
    elastic: function (t, p) {
      if (t === 0 || t === 1) return t;
      var a = Math.max(1, p.amplitude), per = p.period, s = per / (2 * PI) * Math.asin(1 / a);
      return -(a * Math.pow(2, 10 * (t - 1)) * Math.sin((t - 1 - s) * 2 * PI / per));
    },
    bounce: function (t) { return 1 - bounceOut(1 - t); }
  };
  function bounceOut(t) {
    var n = 7.5625, d = 2.75;
    if (t < 1 / d) return n * t * t;
    if (t < 2 / d) return n * (t -= 1.5 / d) * t + 0.75;
    if (t < 2.5 / d) return n * (t -= 2.25 / d) * t + 0.9375;
    return n * (t -= 2.625 / d) * t + 0.984375;
  }
  var FAMILIES = ['bezier', 'sine', 'quad', 'cubic', 'quart', 'quint', 'expo', 'circ', 'back', 'elastic', 'bounce'];
  var LABEL = { bezier: 'Bezier', sine: 'Sine', quad: 'Quad', cubic: 'Cubic', quart: 'Quart', quint: 'Quint', expo: 'Expo', circ: 'Circ', back: 'Back', elastic: 'Elastic', bounce: 'Bounce' };
  function bezierFn(b) {         // CSS cubic-bezier(x1,y1,x2,y2)
    var bx = function (t) { return 3 * b[0] * t * (1 - t) * (1 - t) + 3 * b[2] * t * t * (1 - t) + t * t * t; };
    var by = function (t) { return 3 * b[1] * t * (1 - t) * (1 - t) + 3 * b[3] * t * t * (1 - t) + t * t * t; };
    return function (x) {
      if (x <= 0) return 0; if (x >= 1) return 1;
      var lo = 0, hi = 1, m;
      for (var i = 0; i < 40; i++) { m = (lo + hi) / 2; if (bx(m) < x) lo = m; else hi = m; }
      return by((lo + hi) / 2);
    };
  }
  // spec = { family, dir, bez:[x1,y1,x2,y2], amplitude, period, overshoot }
  function make(spec) {
    var p = { amplitude: spec.amplitude || 1, period: spec.period || 0.3, overshoot: spec.overshoot === undefined ? 1 : spec.overshoot };
    if (spec.family === 'bezier') return bezierFn(spec.bez || [0.42, 0, 0.58, 1]);
    var inn = function (t) { return base[spec.family](t, p); };
    if (spec.dir === 'out') return function (t) { return t <= 0 ? 0 : t >= 1 ? 1 : 1 - inn(1 - t); };
    if (spec.dir === 'inout') return function (t) { return t <= 0 ? 0 : t >= 1 ? 1 : t < 0.5 ? inn(2 * t) / 2 : 1 - inn(2 - 2 * t) / 2; };
    return function (t) { return t <= 0 ? 0 : t >= 1 ? 1 : inn(t); };
  }
  function samples(spec, n) { var f = make(spec), a = []; for (var i = 0; i <= n; i++) a.push(f(i / n)); return a; }
  window.Easing = { FAMILIES: FAMILIES, LABEL: LABEL, make: make, samples: samples };
})();
