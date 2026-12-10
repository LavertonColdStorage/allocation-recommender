/**
 * Live stock from the dotWMS Query API (2026-10-23)
 * ==================================================
 * Builds the same stock rows the page gets from the "Stock On Hand - ULD"
 * export, plus the carton-date index it gets from the "Stock On Hand -
 * Detailed" export, straight from .wms - for a given tenant, warehouse and
 * list of item codes (the HelloFresh codes).
 *
 * The .wms login stays in the lcs-wms-query Worker; this file only knows how
 * to ask for tables and join them. All network access goes through the
 * `query(table, where, join)` function the caller passes in, so the joining
 * logic (buildLiveStock) is pure and unit-tested.
 *
 * Route (verified against same-morning exports: 506/506 pallets identical):
 *   TNT, WHS              tenant and warehouse codes -> IDs
 *   ITM                   item codes -> ItemIDs
 *   ULD1 (per item)       cartons, with BestBeforeDate and UnitQuantity
 *   ULD  (tenant+whs)     pallet barcodes
 *   ULDB (ULDID range)    pallet -> bin;  BIN (warehouse) -> bin code
 *   ATR + InnerJoin=ULD   pallet attributes: Allocation, Disposition,
 *                         PalletStatus, PalletType, EST, OldestCarton...
 *                         (undocumented join - DOTWMS_QUERY_API.md s10)
 *
 *   Browser:  <script src="livestock.js"></script> -> window.LiveStock
 *   Node:     const LS = require('./livestock.js');
 */
(function (global) {
  'use strict';

  function str(v) { return v === undefined || v === null ? '' : String(v); }
  function day(v) { var m = str(v).match(/^(\d{4})-(\d\d)-(\d\d)/); return m ? m[0] : ''; }
  function minusYears(key, years) {
    if (!key) return '';
    var md = key.slice(5);
    return (Number(key.slice(0, 4)) - years) + '-' + md;
  }
  // ULD.CreateDateUTC "2026-10-30 04:28:11" -> Date (when the pallet was scanned in).
  function parseUtc(v) {
    var m = str(v).match(/^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d):(\d\d)/);
    return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : undefined;
  }
  function parseDay(key) {
    var m = str(key).match(/^(\d{4})-(\d\d)-(\d\d)/);
    return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : undefined;
  }

  /** Sorted ULDIDs -> [lo, hi] ranges, splitting where the gap exceeds `gap`. */
  function ranges(ids, gap) {
    var s = ids.map(Number).filter(function (n) { return !isNaN(n); }).sort(function (a, b) { return a - b; });
    var out = [];
    for (var i = 0; i < s.length; i++) {
      if (!out.length || s[i] - out[out.length - 1][1] > gap) out.push([s[i], s[i]]);
      else out[out.length - 1][1] = s[i];
    }
    return out;
  }

  /**
   * Pure join. raw = { tenant, warehouse, items, cartons, ulds, links, bins, attrs }
   * (arrays of Query API rows). Returns { stockRows, cartonDates, stats }.
   * opts.bestBeforeYears: carton production day = best before - this (default 2).
   */
  function buildLiveStock(raw, opts) {
    var years = (opts && opts.bestBeforeYears) || 2;
    var tenantName = str(raw.tenant.TenantName || raw.tenant.TenantCode).toUpperCase();
    var whCode = str(raw.warehouse.WarehouseCode);
    var itemCode = {};
    raw.items.forEach(function (i) { itemCode[str(i.ItemID)] = str(i.ItemCode); });
    var barcode = {}, created = {};
    raw.ulds.forEach(function (u) {
      barcode[str(u.ULDID)] = str(u.Barcode);
      created[str(u.ULDID)] = parseUtc(u.CreateDateUTC);
    });
    var binCode = {}, binZone = {};
    raw.bins.forEach(function (b) {
      binCode[str(b.BinID)] = str(b.BinCode);
      binZone[str(b.BinID)] = str(b.WarehouseZone);
    });
    var binOf = {};
    raw.links.forEach(function (l) { binOf[str(l.ULDID)] = str(l.BinID); });
    var atr = {};
    raw.attrs.forEach(function (a) {
      var k = str(a.ReferenceID);
      (atr[k] = atr[k] || {})[str(a.AttributeName)] = str(a.AttributeValue);
    });

    // Count cartons per pallet per item (UnitQuantity 0 = picked, still listed on an emptied pallet).
    // UnitQuantity is the carton's weight (6.60, 22.85...), so summing it gives the pallet's weight
    // for weight-based orders.
    var perPallet = {}, weightOf = {}, byUld = {}, newest = {}, cartons = 0, skippedPicked = 0;
    raw.cartons.forEach(function (c) {
      var id = str(c.ULDID), item = itemCode[str(c.ItemID)];
      if (!item || !barcode[id]) return;            // not this tenant/warehouse
      if (!(Number(c.UnitQuantity) > 0)) { skippedPicked++; return; }
      var p = perPallet[id] || (perPallet[id] = {});
      p[item] = (p[item] || 0) + 1;
      var w = weightOf[id] || (weightOf[id] = {});
      w[item] = (w[item] || 0) + Number(c.UnitQuantity);
      var prod = minusYears(day(c.BestBeforeDate), years) || 'no date';
      // Newest carton date per pallet and item, for "scanned in recently but
      // the stock is old" rules (JBS Pork). JBS cartons carry PackagingDate,
      // HelloFresh ones only a best before.
      var cd = day(c.PackagingDate) || day(c.ProductionDate) || (prod !== 'no date' ? prod : '');
      if (cd) {
        var nk = id + '|' + item;
        if (!newest[nk] || cd > newest[nk]) newest[nk] = cd;
      }
      var bc = barcode[id];
      var u = byUld[bc] || (byUld[bc] = {});
      u[prod] = (u[prod] || 0) + 1;
      cartons++;
    });

    var stockRows = [], emptied = 0, i = 0;
    Object.keys(perPallet).forEach(function (id) {
      var a = atr[id] || {};
      if (a.PalletStatus === 'Empty') { emptied++; return; }
      var loc = binOf[id] ? (binCode[binOf[id]] || '') : 'No Location';
      Object.keys(perPallet[id]).forEach(function (item) {
        var qty = perPallet[id][item];
        stockRows.push({
          _i: i++, raw: null, live: true,
          tenantCode: tenantName, itemCode: item, warehouseId: whCode,
          location: loc, uld: barcode[id],
          quantity: qty, availableQuantity: qty,
          weight: Math.round(weightOf[id][item] * 100) / 100,
          productionDate: parseDay(a.OldestCarton),
          establishment: a.EST || undefined,
          existingAllocation: a.Allocation || undefined,
          palletStatus: a.PalletStatus || undefined,
          disposition: a.Disposition || undefined,
          palletType: a.PalletType || undefined,
          zone: binOf[id] ? (binZone[binOf[id]] || undefined) : undefined,
          receivedAt: created[id],
          // SMC trays: Thomax keeps a tray BLOCKED until its FreezeHours are done, then AVAILABLE.
          wamasStatus: a.WamasStatus || undefined,
          smcLocation: a.SMCLocation || undefined,
          newestCartonDate: parseDay(newest[id + '|' + item])
        });
      });
    });

    // Normal orders sweep a whole location only if it holds a single item, so
    // the recommender must see EVERY pallet in the locations it might touch -
    // not just the items being ordered. raw.binLinks lists all pallets linked
    // to those bins; any that isn't one of ours holds something else. Each is
    // added as a placeholder row (no tenant, no quantity, never pickable) so
    // the existing mixed-location check works exactly as with the ULD export.
    var ours = {}, touchedBins = {}, others = 0;
    Object.keys(perPallet).forEach(function (id) {
      ours[id] = true;
      if (binOf[id]) touchedBins[binOf[id]] = true;
    });
    (raw.binLinks || []).forEach(function (l) {
      var id = str(l.ULDID), bin = str(l.BinID);
      if (ours[id] || !touchedBins[bin] || !binCode[bin]) return;
      stockRows.push({
        _i: i++, raw: null, live: true, placeholder: true,
        tenantCode: undefined, itemCode: '(other item)', warehouseId: whCode,
        location: binCode[bin], uld: 'ULDID:' + id, quantity: 0, availableQuantity: 0
      });
      others++;
    });

    var ulds = Object.keys(byUld).length;
    return {
      stockRows: stockRows,
      cartonDates: { found: true, byUld: byUld, cartons: cartons, ulds: ulds, source: 'live' },
      stats: { pallets: stockRows.length - others, cartons: cartons, emptiedPallets: emptied, pickedCartonLines: skippedPicked, otherPalletsInSameLocations: others }
    };
  }

  /** Run `jobs` (functions returning promises) at most `n` at a time. */
  function pool(jobs, n) {
    var results = new Array(jobs.length), next = 0;
    function worker() {
      if (next >= jobs.length) return Promise.resolve();
      var k = next++;
      return jobs[k]().then(function (r) { results[k] = r; return worker(); });
    }
    var starters = [];
    for (var w = 0; w < Math.min(n, jobs.length); w++) starters.push(worker());
    return Promise.all(starters).then(function () { return results; });
  }

  function q(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }

  // -------------------------------------------------------------------------
  // Blast holds (JBS Pork, 2026-12-03). The same rules the nightly stock on
  // hand report uses (Dev/jbs-soh-blast-status/waiting_for_blast.py - keep the
  // two in step). Since 30 Nov 2026 fresh JBS Pork is frozen in the SMC, so a
  // pallet is NOT ready to ship when:
  //  - it was received, holds a carton packed within freshDays of the receipt,
  //    has never been put away, and was received within maxWaitDays (waiting
  //    for the robot);
  //  - or it holds a carton that was received on/after smcStart, packed within
  //    freshDays of that receipt, has never been on a tray (traced back through
  //    Transfer In lines to its Receipt) and was received under roomFreezeDays
  //    ago - stock frozen in the racking by hand ("room freeze"). `holds` keeps
  //    stock from the SMC fault of 30 Nov - 1 Dec 2026 held until 8 Dec 2026;
  //  - or it is a tray outside the SMC that is BLOCKED, or was inducted after
  //    its last "Blast Time Tracker" release.
  // Trays inside the SMC are judged by WamasStatus in allocation.js, and zone
  // D4RBLAST by its own rule there.
  // Cover-all, fail safe (Matt, 2026-12-07): stock that has not gone through
  // the SMC and was not packed more than freshDays before receipt is held for
  // roomFreezeDays from receipt wherever it sits. So a pallet is traced when it
  // is new OR holds a recently packed carton (an old pallet topped up with
  // fresh stock); a carton with no pack date counts as fresh; and a recently
  // packed carton whose receipt cannot be traced is held until pack date +
  // freshDays + roomFreezeDays. If it later goes into the SMC, the tray rules
  // take over.
  var TRAY = /^T\d{5}$/;
  var BLAST_DEFAULTS = {
    smcStart: '2026-11-30', freshDays: 5, maxWaitDays: 7, roomFreezeDays: 5,
    holds: [{ from: '2026-11-30', to: '2026-12-01', until: '2026-12-08' }]
  };
  function addDays(key, n) {
    return new Date(parseDay(key).getTime() + n * 86400000).toISOString().slice(0, 10);
  }
  function daysBetween(a, b) { return Math.round((parseDay(b) - parseDay(a)) / 86400000); }
  function melbourneDay(now) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Melbourne', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now || new Date());
  }

  /**
   * Pure. pallet = { id, barcode, binCode, zone, createdDay, wamasStatus,
   * cartons: [{ serial, packDay }] }; logs = { ULDID: ULDL rows } fetched so
   * far. Returns { need: ULDID } when another pallet's log is wanted first,
   * else { hold: 'reason' } or { hold: null }.
   */
  function blastHold(pallet, logs, opts) {
    var o = {}, k;
    for (k in BLAST_DEFAULTS) o[k] = BLAST_DEFAULTS[k];
    for (k in (opts || {})) if (opts[k] !== undefined) o[k] = opts[k];
    var today = o.today || melbourneDay(o.now);
    var recentFrom = addDays(today, -(o.roomFreezeDays + 7));
    if (recentFrom < o.smcStart) recentFrom = o.smcStart;
    // a carton still inside its hold was packed on or after this (or has no pack date)
    var packedSince = addDays(today, -(o.roomFreezeDays + o.freshDays));
    var recentPallet = !!pallet.createdDay && pallet.createdDay >= recentFrom;
    var need = null;
    function logOf(id) {
      if (!logs[id]) { need = need || id; return null; }
      return logs[id].slice().sort(function (a, b) { return Number(a.ULDLID) - Number(b.ULDLID); });
    }

    if (TRAY.test(pallet.barcode)) {
      if (str(pallet.zone).toUpperCase() === 'WAMAS SMC' || str(pallet.binCode).toUpperCase() === 'SMC') return { hold: null };
      if (str(pallet.wamasStatus).toUpperCase() === 'BLOCKED') return { hold: 'Freeze time not complete (tray still BLOCKED)' };
      var tl = logOf(pallet.id);
      if (!tl) return { need: need };
      var ind = 0, rel = 0;
      tl.forEach(function (e) {
        if (e.TransactionType === 'Induction') ind = Number(e.ULDLID);
        if (str(e.Message).indexOf('Blast Time Tracker') !== -1) rel = Number(e.ULDLID);
      });
      return { hold: ind > rel ? 'Freeze time not complete (tray not yet released)' : null };
    }

    // Receipt day of a carton that has never been on a tray; 'tray' if it has
    // been on one; '' if its receipt cannot be traced; null if a log is still needed.
    function received(id, serial, depth) {
      var log = logOf(id);
      if (!log) return null;
      var e = null;
      log.forEach(function (x) {
        if ((x.TransactionType === 'Receipt' || x.TransactionType === 'Transfer In') && str(x.LoggedSerialNumber) === serial) e = x;
      });
      if (!e) return '';
      if (e.TransactionType === 'Receipt') return day(e.Timestamp);
      if (TRAY.test(str(e.ReferenceNumber))) return 'tray';
      if (depth >= 5 || !str(e.ReferenceKey)) return '';
      return received(str(e.ReferenceKey), serial, depth + 1);
    }
    // { n, first, until } for cartons still room freezing, or null.
    function roomFreeze() {
      var n = 0, first = '', until = '';
      pallet.cartons.forEach(function (c) {
        // old carton on an old pallet: nothing to trace
        if (c.packDay && c.packDay < packedSince && !recentPallet) return;
        var rec = received(pallet.id, str(c.serial), 0);
        if (rec === null || rec === 'tray') return;      // log still needed / has been through the SMC
        if (rec === '') {
          // Cannot find its receipt: if in doubt it is held. With no pack date
          // either, count from the day the pallet was made.
          if (c.packDay && c.packDay < packedSince) return;
          var end = c.packDay ? addDays(c.packDay, o.freshDays + o.roomFreezeDays)
            : (pallet.createdDay ? addDays(pallet.createdDay, o.roomFreezeDays) : '');
          if (end && today < end) { n++; if (end > until) until = end; }
          return;
        }
        if (rec < o.smcStart || (c.packDay && daysBetween(c.packDay, rec) > o.freshDays)) return;
        var rel = addDays(rec, o.roomFreezeDays);
        o.holds.forEach(function (h) { if (rec >= h.from && rec <= h.to && h.until > rel) rel = h.until; });
        if (today < rel) { n++; if (!first || rec < first) first = rec; if (rel > until) until = rel; }
      });
      return n ? { n: n, first: first, until: until } : null;
    }

    var candidate = recentPallet || pallet.cartons.some(function (c) { return c.packDay && c.packDay >= packedSince; });
    if (!candidate) return { hold: null };
    var code = str(pallet.binCode), racked = !!code && !/^ROBOT/i.test(code);
    if (racked && str(pallet.zone).toUpperCase() === 'D4RBLAST') return { hold: null };
    var rf = roomFreeze();
    if (need) return { need: need };
    if (rf) return { hold: 'Freeze time not complete - ' + (rf.first ? 'received ' + rf.first + ', ' : '') + 'available from ' + rf.until };
    if (racked) return { hold: null };

    var log = logOf(pallet.id);
    if (!log) return { need: need };
    var receipts = log.filter(function (e) { return e.TransactionType === 'Receipt'; })
      .map(function (e) { return str(e.Timestamp); }).sort();
    if (!receipts.length) return { hold: null };          // built by transfer (robot or a pick)
    var putAway = log.some(function (e) {
      return e.TransactionType === 'ULD Moved' && str(e.CurrentBinLocation) && !/^ROBOT/i.test(str(e.CurrentBinLocation));
    });
    if (putAway) return { hold: null };
    var rec = day(receipts[0]);
    if (daysBetween(rec, today) > o.maxWaitDays) return { hold: null };   // a stray to chase, not waiting stock
    var fresh = pallet.cartons.filter(function (c) { return c.packDay && daysBetween(c.packDay, rec) <= o.freshDays; }).length;
    return { hold: fresh ? 'Freeze time not complete - received ' + rec : null };
  }

  /**
   * Fetch the logs blastHold asks for and return { barcode: reason } for the
   * pallets that must not be allocated. query = the same function loadLiveStock
   * uses. A failed log read rejects: better no recommendation than a wrong one.
   */
  function traceBlastHolds(pallets, query, opts) {
    var logs = {}, pending = {}, holds = {};
    function fetchLog(id) {
      if (!pending[id]) pending[id] = query('ULDL', 'ULDID eq ' + q(id)).then(function (rows) { logs[id] = rows || []; });
      return pending[id];
    }
    function settle(p, guard) {
      var v = blastHold(p, logs, opts);
      if (v.need) {
        if (guard > 60) throw new Error('Blast check for ' + p.barcode + ' needed too many pallet logs');
        return fetchLog(v.need).then(function () { return settle(p, guard + 1); });
      }
      if (v.hold) holds[p.barcode] = v.hold;
      return Promise.resolve();
    }
    return pool(pallets.map(function (p) { return function () { return settle(p, 0); }; }), (opts && opts.concurrency) || 4)
      .then(function () { return holds; });
  }

  /**
   * Fetch everything and build. opts:
   *   query(table, where, join) -> Promise<rows[]>   (pages through results itself)
   *   tenantCode ('HAZEL'), warehouseCode ('LEAKES'), itemCodes ([...] - empty
   *   = every item the tenant has, one ULD1 call each, so it's slower)
   *   onProgress(text), concurrency (default 4)
   */
  function loadLiveStock(opts) {
    var query = opts.query, say = opts.onProgress || function () {}, conc = opts.concurrency || 4;
    var started = Date.now(), raw = {};
    say('Finding tenant and warehouse…');
    return Promise.all([
      query('TNT', 'TenantCode eq ' + q(opts.tenantCode)),
      query('WHS', 'WarehouseCode eq ' + q(opts.warehouseCode))
    ]).then(function (r) {
      if (!r[0].length) throw new Error('Tenant ' + opts.tenantCode + ' not found in .wms');
      if (!r[1].length) throw new Error('Warehouse ' + opts.warehouseCode + ' not found in .wms');
      raw.tenant = r[0][0]; raw.warehouse = r[1][0];
      var tid = raw.tenant.TenantID, wid = raw.warehouse.WarehouseID;
      var codes = opts.itemCodes || [];
      say(codes.length ? 'Looking up ' + codes.length + ' item codes…' : 'Listing every item for ' + opts.tenantCode + '…');
      return (codes.length ? pool(codes.map(function (code) {
        return function () { return query('ITM', 'TenantID eq ' + q(tid) + ' AND ItemCode eq ' + q(code)); };
      }), conc) : query('ITM', 'TenantID eq ' + q(tid)).then(function (all) { return [all]; })).then(function (lists) {
        raw.items = [].concat.apply([], lists);
        if (!raw.items.length) throw new Error(codes.length ? 'None of those item codes exist for ' + opts.tenantCode : 'No items found for ' + opts.tenantCode);
        var read = 0;
        say('Reading cartons for ' + raw.items.length + ' item(s)…');
        return Promise.all([
          pool(raw.items.map(function (it) {
            return function () {
              return query('ULD1', 'ItemID eq ' + q(it.ItemID)).then(function (rows) {
                read++; if (!codes.length) say('Reading cartons… ' + read + ' of ' + raw.items.length + ' items');
                return rows;
              });
            };
          }), conc),
          query('ULD', 'TenantID eq ' + q(tid) + ' AND WarehouseID eq ' + q(wid)),
          query('BIN', 'WarehouseID eq ' + q(wid))
        ]);
      }).then(function (r2) {
        raw.cartons = [].concat.apply([], r2[0]);
        raw.ulds = r2[1]; raw.bins = r2[2];
        var inWh = {};
        raw.ulds.forEach(function (u) { inWh[str(u.ULDID)] = true; });
        var ids = {};
        raw.cartons.forEach(function (c) { if (inWh[str(c.ULDID)] && Number(c.UnitQuantity) > 0) ids[str(c.ULDID)] = true; });
        var idList = Object.keys(ids);
        if (!idList.length) { raw.links = []; raw.attrs = []; return null; }
        var whole = ranges(idList, Infinity)[0];
        var parts = ranges(idList, 2000);
        say('Reading locations and pallet status for ' + idList.length + ' pallets…');
        var done = 0;
        return Promise.all([
          query('ULDB', 'ULDID ge ' + q(whole[0]) + ' AND ULDID le ' + q(whole[1])),
          pool(parts.map(function (rg) {
            return function () {
              return query('ATR', 'ReferenceID ge ' + q(rg[0]) + ' AND ReferenceID le ' + q(rg[1]), 'ULD').then(function (rows) {
                done++; say('Reading pallet status… ' + done + ' of ' + parts.length);
                return rows;
              });
            };
          }), conc)
        ]).then(function (r3) {
          raw.links = r3[0]; raw.attrs = [].concat.apply([], r3[1]);
          // Every other pallet in the same bins (any tenant/item) - for the
          // single-item-location check normal orders depend on.
          var bins = {};
          raw.links.forEach(function (l) { if (ids[str(l.ULDID)]) bins[str(l.BinID)] = true; });
          var binParts = ranges(Object.keys(bins), 200);
          say('Checking which locations are shared (' + Object.keys(bins).length + ' locations)…');
          return pool(binParts.map(function (rg) {
            return function () { return query('ULDB', 'BinID ge ' + q(rg[0]) + ' AND BinID le ' + q(rg[1])); };
          }), conc).then(function (lists) { raw.binLinks = [].concat.apply([], lists); });
        });
      });
    }).then(function () {
      var out = buildLiveStock(raw, opts);
      if (!opts.blastTrace) return out;
      // JBS Pork: mark pallets that have not finished (or started) their freeze.
      var have = {}, byId = {}, binOf = {}, bin = {}, wamas = {};
      out.stockRows.forEach(function (r) { if (!r.placeholder) have[r.uld] = true; });
      raw.links.forEach(function (l) { binOf[str(l.ULDID)] = str(l.BinID); });
      raw.bins.forEach(function (b) { bin[str(b.BinID)] = b; });
      raw.attrs.forEach(function (a) { if (str(a.AttributeName) === 'WamasStatus') wamas[str(a.ReferenceID)] = str(a.AttributeValue); });
      raw.ulds.forEach(function (u) {
        if (!have[str(u.Barcode)]) return;
        var b = bin[binOf[str(u.ULDID)]] || {};
        byId[str(u.ULDID)] = { id: str(u.ULDID), barcode: str(u.Barcode), binCode: str(b.BinCode), zone: str(b.WarehouseZone),
          createdDay: day(u.CreateDate), wamasStatus: wamas[str(u.ULDID)], cartons: [] };
      });
      raw.cartons.forEach(function (c) {
        var p = byId[str(c.ULDID)];
        if (p && Number(c.UnitQuantity) > 0) p.cartons.push({ serial: str(c.SerialNumber), packDay: day(c.PackagingDate) });
      });
      var pallets = Object.keys(byId).map(function (id) { return byId[id]; });
      say('Checking blast status of ' + pallets.length + ' pallets…');
      return traceBlastHolds(pallets, query, { now: opts.now, concurrency: conc }).then(function (holds) {
        out.stockRows.forEach(function (r) { if (holds[r.uld]) r.blastHold = holds[r.uld]; });
        out.stats.blastChecked = true;
        out.stats.blastHeldPallets = Object.keys(holds).length;
        return out;
      });
    }).then(function (out) {
      out.stats.seconds = Math.round((Date.now() - started) / 1000);
      out.stats.loadedAt = new Date();
      out.stats.tenantName = str(raw.tenant.TenantName || raw.tenant.TenantCode).toUpperCase();
      out.stats.warehouseCode = str(raw.warehouse.WarehouseCode);
      out.stats.items = raw.items.length;
      return out;
    });
  }

  var API = { buildLiveStock: buildLiveStock, loadLiveStock: loadLiveStock, ranges: ranges, blastHold: blastHold, traceBlastHolds: traceBlastHolds };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  else global.LiveStock = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
