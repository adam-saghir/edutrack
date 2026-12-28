/* =========================================================
   EduTrack — حساب بالرقم السري + مزامنة مع السيرفر
   البيانات بتفضل على الجهاز (offline-first)، والفرق بيتزامن
   مع Supabase أول ما النت يرجع. مفيش إيميل ولا تسجيل دخول تاني.
   ========================================================= */
(function () {
  'use strict';

  var CFG = window.EDUTRACK_BACKEND || {};
  var SUPA_URL = String(CFG.url || '').trim().replace(/\/+$/, '');
  var SUPA_KEY = String(CFG.anonKey || '').trim();
  var CONFIGURED = !!(SUPA_URL && SUPA_KEY);

  var ACCT_KEY = 'hdr_acct_v1';
  var SYNC_KEY = 'hdr_sync_v1';

  var acct = readAcct();
  var syncing = false;
  var timer = null;
  var quiet = false;
  var lastResult = '';
  var lastError = '';

  function app() { if (!window.__attendance) return null; return window.__attendance; }
  function $(s) { return document.querySelector(s); }
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtWhen(ts) {
    if (!ts) return 'لسه ما اتزامنتش';
    var d = new Date(ts);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
      pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  /* ---------------- الحالة المحفوظة ---------------- */
  function readAcct() {
    try {
      var a = JSON.parse(localStorage.getItem(ACCT_KEY) || '{}');
      return {
        token: String(a.token || ''),
        school: String(a.school || ''),
        lastSync: a.lastSync || 0
      };
    } catch (e) { return { token: '', school: '', lastSync: 0 }; }
  }
  function writeAcct() {
    try { localStorage.setItem(ACCT_KEY, JSON.stringify(acct)); } catch (e) { /* ignore */ }
  }
  function readState() {
    try {
      var s = JSON.parse(localStorage.getItem(SYNC_KEY) || '{}');
      return { students: s.students || {}, attendance: s.attendance || {} };
    } catch (e) { return { students: {}, attendance: {} }; }
  }
  function writeState(s) {
    try { localStorage.setItem(SYNC_KEY, JSON.stringify(s)); } catch (e) { /* ignore */ }
  }

  function fpStudent(s) {
    return [s.token, s.name, s.grade || '', s.phone || '', s.gender || 'm'].join('\u0001');
  }
  function findStudent(db, id) {
    for (var i = 0; i < db.students.length; i++) if (db.students[i].id === id) return db.students[i];
    return null;
  }

  /* ---------------- نداء دوال السيرفر ---------------- */
  function call(fn, body) {
    if (!CONFIGURED) return Promise.reject(new Error('not-configured'));
    return fetch(SUPA_URL + '/rest/v1/rpc/' + fn, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'apikey': SUPA_KEY,
        'Authorization': 'Bearer ' + SUPA_KEY
      },
      body: JSON.stringify(body || {})
    }).then(function (r) {
      return r.text().then(function (t) {
        var j = null;
        try { j = t ? JSON.parse(t) : null; } catch (e) { j = null; }
        if (!r.ok) {
          var msg = (j && (j.message || j.hint || j.details)) || ('HTTP ' + r.status);
          throw new Error(msg);
        }
        return j;
      });
    });
  }

  function codeMsg(code) {
    switch (String(code || '')) {
      case 'auth': return 'الرقم السري محتاج يتكتب تاني (الجلسة خلصت).';
      case 'taken': return 'الرقم السري ده مستخدم بالفعل. اختار رقم تاني.';
      case 'weak': return 'الرقم السري لازم من 6 لـ 12 رقم.';
      case 'bad': return 'الرقم السري غلط.';
      case 'locked': return 'محاولات كتير غلط — استنى شوية وجرب تاني.';
      case 'not-configured': return 'السيرفر مش متظبط.';
      default: return 'حصل خطأ في الاتصال بالسيرفر.';
    }
  }

  /* ---------------- المزامنة ---------------- */
  function runSync() {
    var a = app();
    if (!a) return Promise.reject(new Error('app'));
    var db = a.db();
    var st = readState();
    var pushS = [];
    var pushA = [];
    var delA = [];
    var pulled = { students: 0, records: 0 };
    var nowIso = new Date().toISOString();

    return call('edu_pull', { p_token: acct.token }).then(function (res) {
      if (!res || res.error) throw new Error(codeMsg(res && res.error));

      (res.students || []).forEach(function (r) {
        var local = findStudent(db, r.local_id);
        var known = st.students[r.local_id];
        if (r.deleted) {
          if (!local) return;
          if (known !== undefined && fpStudent(local) !== known) return;
          db.students = db.students.filter(function (x) { return x.id !== r.local_id; });
          return;
        }
        if (!local) {
          if (known === undefined) {
            db.students.push({
              id: r.local_id, token: r.token, name: r.name,
              grade: r.grade || '', phone: r.phone || '',
              gender: r.gender === 'f' ? 'f' : 'm',
              createdAt: Date.now()
            });
            pulled.students++;
          }
          return;
        }
        if (known === undefined) return;
        if (fpStudent(local) !== known) return;
        var remoteFp = [r.token, r.name, r.grade || '', r.phone || '', r.gender || 'm'].join('\u0001');
        if (remoteFp !== known) {
          local.token = r.token;
          local.name = r.name;
          local.grade = r.grade || '';
          local.phone = r.phone || '';
          local.gender = r.gender === 'f' ? 'f' : 'm';
        }
      });

      db.students.forEach(function (s) {
        if (st.students[s.id] !== fpStudent(s)) {
          pushS.push({
            local_id: s.id, token: s.token, name: s.name,
            grade: s.grade || '', phone: s.phone || '',
            gender: s.gender || 'm', deleted: false,
            updated_at: nowIso
          });
        }
      });
      Object.keys(st.students).forEach(function (id) {
        if (!findStudent(db, id)) {
          pushS.push({
            local_id: id, token: '', name: '', grade: '', phone: '',
            gender: 'm', deleted: true, updated_at: nowIso
          });
        }
      });

      (res.attendance || []).forEach(function (r) {
        var day = String(r.day);
        var ts = Date.parse(r.ts);
        if (!ts) return;
        if (!db.attendance[day]) db.attendance[day] = {};
        var cur = db.attendance[day][r.local_id];
        if (!cur || !cur.ts) {
          db.attendance[day][r.local_id] = { ts: ts, name: r.student_name || '' };
          pulled.records++;
        } else if (ts > cur.ts) {
          cur.ts = ts;
          if (r.student_name) cur.name = r.student_name;
        }
      });

      Object.keys(db.attendance).forEach(function (day) {
        var rec = db.attendance[day] || {};
        var knownDay = st.attendance[day] || {};
        Object.keys(rec).forEach(function (id) {
          var v = rec[id];
          if (!v || !v.ts) return;
          if (knownDay[id] !== v.ts) {
            pushA.push({
              local_id: id, student_name: v.name || '',
              day: day, ts: new Date(v.ts).toISOString(), updated_at: nowIso
            });
          }
        });
      });
      Object.keys(st.attendance).forEach(function (day) {
        var knownDay = st.attendance[day] || {};
        var localDay = db.attendance[day] || {};
        Object.keys(knownDay).forEach(function (id) {
          if (!localDay[id]) delA.push({ day: day, local_id: id });
        });
      });

      var s = res.settings || {};
      var emptyLocal = (!db.tpl || !String(db.tpl).trim()) && (!db.school || !String(db.school).trim());
      if (emptyLocal && (s.tpl || s.school)) {
        db.tpl = s.tpl || '';
        db.school = s.school || '';
        if (s.ttl_minutes) db.settings = { ttlMinutes: s.ttl_minutes };
      }
      if (!acct.school && s.school) { acct.school = s.school; writeAcct(); }

      return call('edu_push', {
        p_token: acct.token,
        p_students: pushS,
        p_attendance: pushA,
        p_del_attendance: delA,
        p_settings: {
          tpl: db.tpl || '',
          school: db.school || '',
          ttl_minutes: (db.settings && db.settings.ttlMinutes) || 120
        }
      });
    }).then(function (res) {
      if (res && res.error) throw new Error(codeMsg(res.error));
      var a3 = app();
      var db3 = a3.db();
      var ns = { students: {}, attendance: {} };
      db3.students.forEach(function (s) { ns.students[s.id] = fpStudent(s); });
      Object.keys(db3.attendance).forEach(function (day) {
        ns.attendance[day] = {};
        Object.keys(db3.attendance[day]).forEach(function (id) {
          var rec = db3.attendance[day][id];
          if (rec && rec.ts) ns.attendance[day][id] = rec.ts;
        });
      });
      writeState(ns);
      acct.lastSync = Date.now();
      writeAcct();
      quiet = true;
      a3.save();
      quiet = false;
      a3.renderAll();
      return { up: pushS.length + pushA.length, down: pulled.students + pulled.records };
    });
  }

  function syncNow(opts) {
    opts = opts || {};
    if (!CONFIGURED) return Promise.resolve({ ok: false, reason: 'not-configured' });
    if (!acct.token) return Promise.resolve({ ok: false, reason: 'unlinked' });
    if (syncing) return Promise.resolve({ ok: false, reason: 'busy' });
    syncing = true;
    lastError = '';
    render();
    return runSync().then(function (r) {
      lastResult = 'اتزامنت: رفع ' + r.up + ' وتنزيل ' + r.down;
      return { ok: true, up: r.up, down: r.down };
    }).catch(function (e) {
      var msg = String((e && e.message) || e || '');
      if (/الرقم السري محتاج/.test(msg) || /الجلسة/.test(msg)) {
        acct.token = '';
        writeAcct();
        var a4 = app();
        if (a4 && a4.toast) a4.toast('الرقم السري محتاج يتكتب تاني');
        if (a4 && a4.renderAll) a4.renderAll();
      }
      lastError = msg || 'المزامنة ما تمتش';
      lastResult = '';
      return { ok: false, reason: 'error', error: lastError };
    }).then(function (r) {
      syncing = false;
      render();
      return r;
    });
  }

  function touch() {
    if (!CONFIGURED || !acct.token || quiet) return;
    clearTimeout(timer);
    timer = setTimeout(function () { syncNow({ silent: true }); }, 3500);
  }

  /* ---------------- الحساب ---------------- */
  function register(secret, school) {
    return call('edu_register', { p_secret: secret, p_school: school || '' }).then(function (res) {
      if (!res || res.error) return { ok: false, error: codeMsg(res && res.error) };
      acct.token = res.token || '';
      acct.school = school || '';
      acct.lastSync = 0;
      writeAcct();
      return { ok: true };
    }).catch(function (e) {
      return { ok: false, error: String((e && e.message) || e) };
    });
  }

  function login(secret) {
    return call('edu_login', { p_secret: secret }).then(function (res) {
      if (!res || res.error) return { ok: false, error: codeMsg(res && res.error) };
      acct.token = res.token || '';
      acct.school = res.school || '';
      acct.lastSync = 0;
      writeAcct();
      return { ok: true };
    }).catch(function (e) {
      return { ok: false, error: String((e && e.message) || e) };
    });
  }

  function changeSecret(next) {
    if (!acct.token) return Promise.resolve({ ok: false, error: codeMsg('auth') });
    return call('edu_change_secret', { p_token: acct.token, p_new: next }).then(function (res) {
      if (!res || res.error) return { ok: false, error: codeMsg(res && res.error) };
      if (res.token) { acct.token = res.token; writeAcct(); }
      return { ok: true };
    }).catch(function (e) {
      return { ok: false, error: String((e && e.message) || e) };
    });
  }

  function unlink() {
    acct = { token: '', school: '', lastSync: 0 };
    writeAcct();
    try { localStorage.removeItem(SYNC_KEY); } catch (e) { /* ignore */ }
    render();
  }

  /* ---------------- الواجهة ---------------- */
  function state() {
    return {
      configured: CONFIGURED,
      linked: !!acct.token,
      syncing: syncing,
      lastSync: acct.lastSync,
      school: acct.school,
      last: lastResult,
      error: lastError
    };
  }

  function render() {
    var st = state();
    var chip = $('#syncChip');
    if (chip) {
      chip.textContent = !st.configured ? 'على الجهاز'
        : (st.syncing ? 'بيزامن…' : (st.linked ? 'متزامن' : 'على الجهاز'));
    }
    var stateChip = $('#accountState');
    if (stateChip) {
      stateChip.textContent = !st.configured ? 'جهاز بس'
        : (st.linked ? (st.syncing ? 'بيزامن…' : 'متزامن') : 'مش مربوط');
    }
    var line = $('#archStatusLine');
    if (line) {
      if (!st.configured) {
        line.textContent = 'السيرفر مش متظبط، فالبيانات على الجهاز ده بس.';
      } else if (st.linked) {
        line.innerHTML = 'البيانات بتتزامن مع السيرفر. آخر مزامنة: <b>' + esc(fmtWhen(st.lastSync)) + '</b>' +
          (st.last ? '<br>' + esc(st.last) : '') +
          (st.error ? '<br><span style="color:#fb7185">' + esc(st.error) + '</span>' : '');
      } else {
        line.textContent = 'الجهاز ده مش مربوط بحساب. اعمل رقم سري أو اربطه برقم موجود عشان الأرشيف يشتغل من أي جهاز.';
      }
    }
    var open = $('#archOpenLink');
    if (open) open.style.display = st.linked ? '' : 'none';
    var linkInput = $('#archLinkInput');
    if (linkInput && !linkInput.value) {
      try { linkInput.value = new URL('archive.html', window.location.href).href; }
      catch (e) { linkInput.value = 'archive.html'; }
    }
    var syncBtn = $('#archSyncBtn');
    if (syncBtn) syncBtn.disabled = !st.linked || st.syncing;
  }

  /* ---------------- التشغيل ---------------- */
  function init() {
    render();
    if (!CONFIGURED) return;
    var linkBtn = $('#archLinkCopy');
    if (linkBtn) {
      linkBtn.addEventListener('click', function () {
        var input = $('#archLinkInput');
        if (!input) return;
        var v = input.value;
        function done() { if (window.__attendance && window.__attendance.toast) window.__attendance.toast('اتنسخ لينك الأرشيف'); }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(v).then(done, function () { input.select(); });
        } else {
          input.select();
          try { document.execCommand('copy'); done(); } catch (e) { /* ignore */ }
        }
      });
    }
    if (acct.token) syncNow({ silent: true });
    window.addEventListener('online', function () { if (acct.token) syncNow({ silent: true }); });
    setInterval(function () { if (acct.token && !syncing) syncNow({ silent: true }); }, 120000);
  }

  window.EduSync = {
    configured: CONFIGURED,
    linked: function () { return !!acct.token; },
    state: state,
    register: register,
    login: login,
    changeSecret: changeSecret,
    unlink: unlink,
    syncNow: syncNow,
    touch: touch,
    render: render
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
