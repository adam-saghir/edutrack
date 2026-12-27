/* =========================================================
   EduTrack — حساب المستر + المزامنة مع السرفر
   التطبيق شغال من غير نت: البيانات بتفضل في localStorage،
   والفرق بيتزامن مع السرفر أول ما النت يرجع.
   ========================================================= */
(function () {
  'use strict';

  var CFG = window.EDUTRACK_BACKEND || {};
  var SUPA_URL = String(CFG.url || '').trim();
  var SUPA_KEY = String(CFG.anonKey || '').trim();
  var CONFIGURED = !!(SUPA_URL && SUPA_KEY);
  var SDK_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js';
  var SYNC_KEY = 'hdr_sync_v1';

  var A = null;
  var client = null;
  var sdkLoad = null;
  var syncing = false;
  var quiet = false;
  var timer = null;
  var session = null;
  var busy = false;
  var errMsg = '';
  var lastResult = '';

  function app() { if (!A && window.__attendance) A = window.__attendance; return A; }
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
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  /* ---------------- الحالة المحفوظة ---------------- */
  function readState() {
    try {
      var s = JSON.parse(localStorage.getItem(SYNC_KEY) || '{}');
      return { students: s.students || {}, attendance: s.attendance || {}, lastAt: s.lastAt || 0 };
    } catch (e) { return { students: {}, attendance: {}, lastAt: 0 }; }
  }
  function writeState(s) {
    try { localStorage.setItem(SYNC_KEY, JSON.stringify(s)); } catch (e) { /* ignore */ }
  }

  function fpStudent(s) {
    return [s.token, s.name, s.grade || '', s.phone || '', s.gender || 'm'].join('\u0001');
  }
  function fpRow(r) {
    return [r.token, r.name, r.grade || '', r.phone || '', r.gender || 'm'].join('\u0001');
  }
  function findStudent(db, id) {
    for (var i = 0; i < db.students.length; i++) if (db.students[i].id === id) return db.students[i];
    return null;
  }

  /* ---------------- مكتبة Supabase ---------------- */
  function loadSdk() {
    if (window.supabase && window.supabase.createClient) return Promise.resolve(true);
    if (sdkLoad) return sdkLoad;
    sdkLoad = new Promise(function (resolve) {
      var s = document.createElement('script');
      s.src = SDK_URL;
      s.async = true;
      s.onload = function () { resolve(!!(window.supabase && window.supabase.createClient)); };
      s.onerror = function () { resolve(false); };
      document.head.appendChild(s);
    });
    return sdkLoad;
  }

  function getClient() {
    if (!CONFIGURED) return Promise.resolve(null);
    if (client) return Promise.resolve(client);
    return loadSdk().then(function (ok) {
      if (!ok) return null;
      client = window.supabase.createClient(SUPA_URL, SUPA_KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
      });
      return client;
    });
  }

  function checkErr(res) {
    if (res && res.error) throw res.error;
    return res;
  }
  function seq(fns) {
    return fns.reduce(function (p, fn) { return p.then(fn); }, Promise.resolve());
  }
  function pullAll(c, table, cols, orderBy, size) {
    var out = [], page = 0;
    size = size || 500;
    function step() {
      return c.from(table).select(cols).order(orderBy, { ascending: true })
        .range(page * size, page * size + size - 1)
        .then(function (res) {
          if (res.error) throw res.error;
          var rows = res.data || [];
          out = out.concat(rows);
          page++;
          if (rows.length === size && page < 60) return step();
          return out;
        });
    }
    return step();
  }
  function pushBatches(c, table, rows, onConflict) {
    if (!rows.length) return Promise.resolve();
    var chunks = [], size = 200, i;
    for (i = 0; i < rows.length; i += size) chunks.push(rows.slice(i, i + size));
    return seq(chunks.map(function (chunk) {
      return function () {
        return c.from(table).upsert(chunk, { onConflict: onConflict }).then(checkErr);
      };
    }));
  }

  /* ---------------- المزامنة ---------------- */
  function runSync(c, user) {
    var a = app();
    if (!a) return Promise.resolve({ ok: false, reason: 'app' });
    var db = a.db();
    var st = readState();
    var nowIso = new Date().toISOString();
    var pushStudents = [];
    var pushAttendance = [];
    var localDeletes = [];
    var pulled = { students: 0, records: 0 };

    return pullAll(c, 'students', 'local_id,token,name,grade,phone,gender,deleted', 'local_id').then(function (rows) {
      rows.forEach(function (r) {
        var local = findStudent(db, r.local_id);
        var known = st.students[r.local_id];
        if (r.deleted) {
          if (!local) return;
          if (known !== undefined && fpStudent(local) !== known) return;   // اتعدل هنا: منمسحوش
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
        if (known === undefined) return;                 // جديد هنا: هيترفع
        if (fpStudent(local) !== known) return;           // اتعدل هنا: هيترفع
        if (fpRow(r) !== known) {                         // اتعدل هناك: ينزل
          local.token = r.token;
          local.name = r.name;
          local.grade = r.grade || '';
          local.phone = r.phone || '';
          local.gender = r.gender === 'f' ? 'f' : 'm';
        }
      });

      db.students.forEach(function (s) {
        if (st.students[s.id] !== fpStudent(s)) {
          pushStudents.push({
            teacher_id: user.id, local_id: s.id, token: s.token, name: s.name,
            grade: s.grade || '', phone: s.phone || '', gender: s.gender || 'm',
            deleted: false, updated_at: nowIso
          });
        }
      });
      Object.keys(st.students).forEach(function (id) {
        if (!findStudent(db, id)) localDeletes.push(id);
      });

      return pullAll(c, 'attendance', 'local_id,student_name,day,ts', 'id');
    }).then(function (rows) {
      rows.forEach(function (r) {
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
            pushAttendance.push({
              teacher_id: user.id, local_id: id, student_name: v.name || '',
              day: day, ts: new Date(v.ts).toISOString(), updated_at: nowIso
            });
          }
        });
      });

      return pushBatches(c, 'students', pushStudents, 'teacher_id,local_id');
    }).then(function () {
      return seq(localDeletes.map(function (id) {
        return function () {
          return c.from('students').update({ deleted: true, updated_at: nowIso })
            .eq('local_id', id).then(checkErr);
        };
      }));
    }).then(function () {
      return pushBatches(c, 'attendance', pushAttendance, 'teacher_id,day,local_id');
    }).then(function () {
      var dels = [];
      Object.keys(st.attendance).forEach(function (day) {
        var knownDay = st.attendance[day] || {};
        var localDay = db.attendance[day] || {};
        Object.keys(knownDay).forEach(function (id) {
          if (!localDay[id]) dels.push({ day: day, id: id });
        });
      });
      return seq(dels.map(function (d) {
        return function () {
          return c.from('attendance').delete().eq('day', d.day).eq('local_id', d.id).then(checkErr);
        };
      }));
    }).then(function () {
      return c.from('teacher_settings').select('tpl,school,ttl_minutes').maybeSingle().then(function (res) {
        if (res.error) return null;
        var row = res.data;
        if (row) {
          var emptyLocal = (!db.tpl || !String(db.tpl).trim()) && (!db.school || !String(db.school).trim());
          if (emptyLocal && (row.tpl || row.school)) {
            db.tpl = row.tpl || '';
            db.school = row.school || '';
            if (row.ttl_minutes) db.settings = { ttlMinutes: row.ttl_minutes };
          }
        }
        return c.from('teacher_settings').upsert({
          teacher_id: user.id,
          tpl: db.tpl || '',
          school: db.school || '',
          ttl_minutes: (db.settings && db.settings.ttlMinutes) || 120,
          updated_at: nowIso
        }, { onConflict: 'teacher_id' }).then(checkErr);
      });
    }).then(function () {
      var a3 = app();
      var db3 = a3.db();
      var ns = { students: {}, attendance: {}, lastAt: Date.now() };
      db3.students.forEach(function (s) { ns.students[s.id] = fpStudent(s); });
      Object.keys(db3.attendance).forEach(function (day) {
        ns.attendance[day] = {};
        Object.keys(db3.attendance[day]).forEach(function (id) {
          var rec = db3.attendance[day][id];
          if (rec && rec.ts) ns.attendance[day][id] = rec.ts;
        });
      });
      writeState(ns);
      quiet = true;
      a3.save();
      quiet = false;
      a3.renderAll();
      return { ok: true, up: pushStudents.length + pushAttendance.length, down: pulled.students + pulled.records };
    });
  }

  function syncNow(opts) {
    opts = opts || {};
    if (!CONFIGURED) return Promise.resolve({ ok: false, reason: 'not-configured' });
    if (syncing) return Promise.resolve({ ok: false, reason: 'busy' });
    syncing = true;
    errMsg = '';
    if (!opts.silent) render();
    return getClient().then(function (c) {
      if (!c) return { ok: false, reason: 'sdk' };
      return c.auth.getSession().then(function (res) {
        var s = res && res.data ? res.data.session : null;
        if (!s || !s.user) { session = null; return { ok: false, reason: 'auth' }; }
        session = s;
        return runSync(c, s.user);
      });
    }).then(function (r) {
      if (r && r.ok) {
        lastResult = 'اتزامنت: رفع ' + r.up + ' وتنزيل ' + r.down;
      } else if (r && r.reason === 'auth') {
        lastResult = 'محتاج تسجيل دخول';
      } else if (r && r.reason !== 'busy') {
        lastResult = 'المزامنة ما تمتش';
      }
      return r;
    }).catch(function (e) {
      errMsg = String((e && (e.message || e.error_description || e.hint)) || e || 'خطأ');
      lastResult = 'المزامنة ما تمتش';
      return { ok: false, reason: 'error', error: errMsg };
    }).then(function (r) {
      syncing = false;
      render();
      return r;
    });
  }

  function touch() {
    if (!CONFIGURED || quiet) return;
    clearTimeout(timer);
    timer = setTimeout(function () { syncNow({ silent: true }); }, 4000);
  }

  /* ---------------- الحساب ---------------- */
  function refreshSession() {
    return getClient().then(function (c) {
      if (!c) return null;
      return c.auth.getSession().then(function (res) {
        session = res && res.data ? res.data.session : null;
        return session;
      });
    }).catch(function () { return null; });
  }

  function signIn(email, pass) {
    busy = true; errMsg = ''; render();
    return getClient().then(function (c) {
      if (!c) throw new Error('المكتبة مش محمّلة — اتأكد من النت');
      return c.auth.signInWithPassword({ email: email, password: pass });
    }).then(function (res) {
      if (res.error) throw res.error;
      session = res.data.session;
      busy = false;
      return syncNow({ silent: false });
    }).catch(function (e) {
      busy = false;
      errMsg = translateAuth(e);
      render();
      return null;
    });
  }

  function signUp(email, pass) {
    busy = true; errMsg = ''; render();
    return getClient().then(function (c) {
      if (!c) throw new Error('المكتبة مش محمّلة — اتأكد من النت');
      return c.auth.signUp({ email: email, password: pass });
    }).then(function (res) {
      if (res.error) throw res.error;
      busy = false;
      if (res.data && res.data.session) {
        session = res.data.session;
        return syncNow({ silent: false });
      }
      errMsg = 'تم إنشاء الحساب. افتح إيميلك وأكد الحساب، وبعدها ادخل من هنا.';
      render();
      return null;
    }).catch(function (e) {
      busy = false;
      errMsg = translateAuth(e);
      render();
      return null;
    });
  }

  function signOut() {
    return getClient().then(function (c) {
      if (!c) return null;
      return c.auth.signOut();
    }).then(function () {
      session = null;
      lastResult = '';
      render();
    }).catch(function () { session = null; render(); });
  }

  function translateAuth(e) {
    var m = String((e && (e.message || e.error_description)) || e || '');
    if (/Invalid login credentials/i.test(m)) return 'الإيميل أو الباسورد غلط.';
    if (/already registered|already been registered|User already/i.test(m)) return 'الإيميل ده متسجل بالفعل. ادخل بدل ما تعمل حساب جديد.';
    if (/Password should be at least/i.test(m)) return 'الباسورد قصير — لازم 6 حروف على الأقل.';
    if (/rate limit|too many/i.test(m)) return 'محاولات كتير — استنى شوية وجرب تاني.';
    if (/Email not confirmed/i.test(m)) return 'الحساب لسه ما اتأكدش. افتح إيميلك واضغط لينك التأكيد.';
    if (/fetch|network|Failed to fetch/i.test(m)) return 'مفيش نت — جرّب تاني لما النت يرجع.';
    return m || 'حصل خطأ، جرّب تاني.';
  }

  function genPassword() {
    var chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%*-_';
    var out = '', i, arr = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(arr);
    else for (i = 0; i < 16; i++) arr[i] = Math.floor(Math.random() * 256);
    for (i = 0; i < 16; i++) out += chars.charAt(arr[i] % chars.length);
    return out;
  }

  /* ---------------- الواجهة ---------------- */
  function render() {
    var box = $('#accountBody');
    if (!box) return;
    var stateChip = $('#accountState');
    var html = '';

    if (!CONFIGURED) {
      if (stateChip) stateChip.textContent = 'على الجهاز';
      html = '<p class="section-hint">السرفر لسه مش متظبط، فالبيانات على الجهاز ده بس. ' +
        'أول ما يتحط رابط السرفر والمفتاح في <b>supabase-config.js</b> هتشتغل المزامنة والأرشيف من أي جهاز.</p>';
      box.innerHTML = html;
      return;
    }

    if (!session) {
      if (stateChip) stateChip.textContent = 'مش داخل';
      html =
        '<p class="section-hint">ادخل بحساب المدرس عشان البيانات تتزامن مع السرفر وتفتح الأرشيف من أي جهاز. ' +
        'البيانات اللي على الموبايل هتترفع أول مزامنة.</p>' +
        '<div class="field"><label for="accEmail">الإيميل</label>' +
        '<input class="input ltr" id="accEmail" type="email" autocomplete="username" placeholder="name@example.com"></div>' +
        '<div class="field"><label for="accPass">الباسورد</label>' +
        '<input class="input ltr" id="accPass" type="password" autocomplete="current-password" placeholder="••••••••"></div>' +
        (errMsg ? '<div class="err show">' + esc(errMsg) + '</div>' : '') +
        '<div class="row">' +
        '<button class="btn" type="button" id="accSignIn">دخول</button>' +
        '<button class="btn btn-quiet" type="button" id="accSignUp">حساب جديد</button>' +
        '</div>' +
        '<p class="section-hint" style="margin-top:10px">حساب جديد؟ التطبيق بيعمل باسورد قوي لوحده — دوس «حساب جديد» وهتلاقيه في الخانة، احفظه في مكان آمن.</p>';
      box.innerHTML = html;
      wireSignedOut();
      return;
    }

    if (stateChip) stateChip.textContent = 'متزامن';
    html =
      '<div class="acc-row"><span>الحساب</span><b dir="ltr">' + esc(session.user.email || '') + '</b></div>' +
      '<div class="acc-row"><span>آخر مزامنة</span><b id="accLast">' + esc(fmtWhen(readState().lastAt)) + '</b></div>' +
      (lastResult ? '<p class="section-hint">' + esc(lastResult) + '</p>' : '') +
      (errMsg ? '<div class="err show">' + esc(errMsg) + '</div>' : '') +
      '<div class="row" style="margin-top:12px">' +
      '<button class="btn" type="button" id="accSync"' + (busy || syncing ? ' disabled' : '') + '>' + (syncing ? 'بيزامن…' : 'زامن دلوقتي') + '</button>' +
      '<button class="btn btn-quiet" type="button" id="accOut">خروج</button>' +
      '</div>';
    box.innerHTML = html;
    var sBtn = $('#accSync');
    if (sBtn) sBtn.addEventListener('click', function () { syncNow({ silent: false }); });
    var oBtn = $('#accOut');
    if (oBtn) oBtn.addEventListener('click', function () { signOut(); });
  }

  function wireSignedOut() {
    var si = $('#accSignIn');
    var su = $('#accSignUp');
    if (si) si.addEventListener('click', function () {
      var e = ($('#accEmail').value || '').trim();
      var p = ($('#accPass').value || '');
      if (!e || e.indexOf('@') < 0) { errMsg = 'اكتب إيميل صح.'; render(); return; }
      if (p.length < 6) { errMsg = 'الباسورد لازم 6 حروف على الأقل.'; render(); return; }
      signIn(e, p);
    });
    if (su) su.addEventListener('click', function () {
      var e = ($('#accEmail').value || '').trim();
      if (!e || e.indexOf('@') < 0) { errMsg = 'اكتب إيميل صح.'; render(); return; }
      var p = ($('#accPass').value || '');
      if (!p || p.length < 6) {
        p = genPassword();
        $('#accPass').value = p;
        $('#accPass').type = 'text';
        errMsg = 'عملتلك باسورد قوي. احفظه، وبعد كده دوس «حساب جديد» تاني.';
        render();
        var f = $('#accPass');
        if (f) { f.value = p; f.type = 'text'; }
        return;
      }
      signUp(e, p);
    });
  }

  /* ---------------- لينك الأرشيف ---------------- */
  function wireArchiveLink() {
    var input = $('#archLinkInput');
    if (!input) return;
    try {
      input.value = new URL('archive.html', window.location.href).href;
    } catch (e) { input.value = 'archive.html'; }
    var btn = $('#archLinkCopy');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var v = input.value;
      function done() {
        if (window.__attendance && typeof window.__attendance.toast === 'function') {
          window.__attendance.toast('اتنسخ لينك الأرشيف');
        }
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(v).then(done, function () { input.select(); });
      } else {
        input.select();
        try { document.execCommand('copy'); done(); } catch (e) { /* ignore */ }
      }
    });
  }

  /* ---------------- التشغيل ---------------- */
  function init() {
    if (!app()) return;
    wireArchiveLink();
    render();
    if (!CONFIGURED) return;
    refreshSession().then(function (s) {
      render();
      if (s) syncNow({ silent: true });
    });
    window.addEventListener('online', function () { if (session) syncNow({ silent: true }); });
    setInterval(function () { if (session && !syncing) syncNow({ silent: true }); }, 120000);
  }

  window.EduSync = {
    touch: touch,
    syncNow: syncNow,
    configured: CONFIGURED,
    render: render,
    state: function () { return { configured: CONFIGURED, session: session, syncing: syncing, err: errMsg, last: lastResult }; }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
