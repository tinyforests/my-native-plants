/**
 * Find My Native Plants — planting-list fulfilment
 * ---------------------------------------------------------------------------
 * Paste into the SAME Apps Script project as Code.gs (it reuses CONFIG, sheet_(),
 * findRowByToken_ and unsubscribeUrl). Replaces the one-off SendHarry.gs.
 *
 * How a confirmed subscriber gets their list:
 *   1. They click Confirm  -> Code.gs doGet calls fulfil_(row) straight away.
 *   2. Belt and braces: processQueue() runs every 15 min and picks up anyone
 *      CONFIRMED and not yet served (e.g. if the instant attempt failed).
 *
 * fulfil_ looks up a curated list for the subscriber's vegetation community at
 *   https://findmynativeplants.com.au/lists/<SYSTEM>-<CODE>.json   (lists/ in the repo)
 * and then:
 *   - list exists, "reviewed": true   -> SENDS it automatically, stamps sentAt.
 *   - list exists, "reviewed": false  -> creates a Gmail DRAFT for Tyson to check and
 *                                        send, stamps draftedAt, emails ADMIN.
 *   - no list yet                     -> stamps needsListAt, emails ADMIN once per
 *                                        community. When the list is later added to
 *                                        lists/, the next queue run serves everyone
 *                                        waiting on it.
 *
 * The integrity gate stays: nothing reaches a subscriber unless a human has marked that
 * community's list reviewed (or sends the draft themselves). The cost of curation is now
 * once per vegetation community, not once per person.
 *
 * SETUP (once): paste, Save, select installTrigger, Run, approve the Gmail scope.
 * Then redeploy the web app (Deploy > Manage deployments > edit > New version) so the
 * instant-on-confirm hook in Code.gs goes live.
 */

var FULFIL = {
  LIST_BASE: 'https://findmynativeplants.com.au/lists/',
  ADMIN: 'tyson@gardenerandson.com',
  // Same offer and terms as the Find My EVC emails. Collection is from Hawthorn, so it is only shown
  // to Victorian subscribers. Set REGISTRY_OFFER to '' to switch it off everywhere.
  REGISTRY_OFFER: 'Register your garden and receive six free indigenous plants chosen for your garden.',
  OFFER_TERMS: 'One bundle per household. Collect from 140 Auburn Road, Hawthorn. While stocks last.',
  OFFER_URL: 'https://ecologicalregistry.org/gardens-that-give-back/?src=findmyevc',
  OFFER_STATES: ['VIC'],
  AUTO_SEND_REVIEWED: true   // false = draft everything, even reviewed lists
};

/** One-time: install the 15-minute queue trigger (safe to re-run). */
function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'processQueue') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('processQueue').timeBased().everyMinutes(15).create();
  Logger.log('processQueue trigger installed (every 15 min).');
}

/** Time-driven: serve every CONFIRMED row that hasn't been sent or drafted. */
function processQueue() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return;
  try {
    var sh = sheet_();
    var col = cols_(sh);
    var data = sh.getDataRange().getValues();
    var alerted = {};
    for (var i = 1; i < data.length; i++) {
      var r = data[i];
      if (r[col.status - 1] !== 'CONFIRMED') continue;
      if (r[col.sentAt - 1] || r[col.draftedAt - 1]) continue;
      fulfilRow_(sh, col, i + 1, alerted);
      data = sh.getDataRange().getValues(); // stamps may have touched sibling rows
    }
  } finally {
    lock.releaseLock();
  }
}

/** Called from Code.gs doGet straight after a confirm. Never throws. */
function fulfil_(row) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return 'busy'; // the queue will pick it up
  try {
    var sh = sheet_();
    return fulfilRow_(sh, cols_(sh), row, {});
  } catch (err) {
    Logger.log('fulfil_ failed for row ' + row + ': ' + err);
    return 'error';
  } finally {
    lock.releaseLock();
  }
}

function fulfilRow_(sh, col, row, alerted) {
  var v = sh.getRange(row, 1, 1, sh.getLastColumn()).getValues()[0];
  var sub = {
    email: v[col.email - 1], token: v[col.token - 1], address: v[col.address - 1],
    state: v[col.state - 1], system: v[col.system - 1], code: String(v[col.code - 1]),
    name: v[col.name - 1], needsListAt: v[col.needsListAt - 1]
  };
  if (v[col.status - 1] !== 'CONFIRMED') return 'skip';
  if (v[col.sentAt - 1] || v[col.draftedAt - 1]) return 'done';  // re-clicked confirm, etc.
  if (!sub.email || !sub.token || !sub.code) return 'skip';
  if (String(v[col.page - 1]) === '/backend-test') return 'skip';

  // Mixed polygons come through as "12.1.1/12.3.6" (dominant first). Prefer a list curated for
  // the exact mix; otherwise fall back to the dominant community's list.
  var key = listKey_(sub.system, sub.code);
  var list = null;

  // Victoria: the site only resolves the broad national MVS class, but our lists are written per
  // EVC. Look the address up against DEECA's EVC map here and prefer the EVC list when we have it.
  if (String(sub.state).toUpperCase() === 'VIC') {
    var evc = vicEvc_(sub.address);
    if (evc) {
      sub.evc = evc;
      key = listKey_('EVC', evc.code);
      list = fetchList_(key);
    }
  }

  if (!list) list = fetchList_(listKey_(sub.system, sub.code));
  var parts = sub.code.split('/');
  if (!list && parts.length > 1) list = fetchList_(listKey_(sub.system, parts[0]));

  if (!list) {
    if (!sub.needsListAt) {
      stampSiblings_(sh, col, sub, 'needsListAt');
      if (!alerted[key]) { notifyNeedsList_(sub, key); alerted[key] = true; }
    }
    return 'needs-list';
  }

  // Lists sent by hand before automation (or by a previous run that failed to stamp) live in
  // Sent mail, not the sheet. Check there so nobody gets the same list twice.
  if (sentBefore_(sub.email, list.vegTitle)) {
    stampSiblings_(sh, col, sub, 'sentAt');
    return 'already-sent';
  }

  var mail = composeList_(list, sub);
  if (list.reviewed && FULFIL.AUTO_SEND_REVIEWED) {
    sendAsGS_(sub.email, mail.subject, mail.text, { htmlBody: mail.html });
    stampSiblings_(sh, col, sub, 'sentAt');
    return 'sent';
  }

  GmailApp.createDraft(sub.email, mail.subject, mail.text, gsOpts_({ htmlBody: mail.html }));
  stampSiblings_(sh, col, sub, 'draftedAt');
  notifyDraft_(sub, key, mail.subject);
  return 'drafted';
}

/* ---------- lists ---------- */

function listKey_(system, code) {
  return (String(system) + '-' + String(code)).trim()
    .replace(/[\s\/]+/g, '-').replace(/[^A-Za-z0-9.\-]/g, '');
}

function fetchList_(key) {
  var url = FULFIL.LIST_BASE + encodeURIComponent(key) + '.json?v=' + Date.now();
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
  if (res.getResponseCode() !== 200) return null;
  try {
    var list = JSON.parse(res.getContentText());
    return (list && list.layers && list.layers.length) ? list : null;
  } catch (e) {
    return null;
  }
}

function sentBefore_(email, vegTitle) {
  var words = String(vegTitle || '').split(/[^A-Za-z]+/).filter(function (w) { return w.length > 3; });
  var q = 'in:sent to:' + email + ' subject:"indigenous planting list"' +
          words.map(function (w) { return ' subject:' + w; }).join('');
  return GmailApp.search(q, 0, 1).length > 0;
}

/* ---------- Victorian EVC lookup ---------- */

var EVC_WFS = 'https://opendata.maps.vic.gov.au/geoserver/wfs';
var EVC_MOSAIC = { '921': '2', '904': '2', '1': '160' }; // same remap as evc-fetch.js

/** Address -> { code, name } from DEECA's 1750 EVC layer, or null. Never throws. */
function vicEvc_(address) {
  try {
    if (!address) return null;
    var geo = Maps.newGeocoder().setRegion('au').geocode(String(address));
    if (!geo || geo.status !== 'OK' || !geo.results.length) return null;
    var loc = geo.results[0].geometry.location;
    return evcAt_(loc.lat, loc.lng);
  } catch (e) {
    Logger.log('vicEvc_ failed for "' + address + '": ' + e);
    return null;
  }
}

function evcAt_(lat, lon) {
  var b = 0.003; // ~300 m box, then point-in-polygon picks the exact one
  var feats = wfsFeatures_([lat - b, lon - b, lat + b, lon + b]);      // lat,lon axis order
  if (!feats.length) feats = wfsFeatures_([lon - b, lat - b, lon + b, lat + b]); // lon,lat
  if (!feats.length) return null;
  var hit = null;
  for (var i = 0; i < feats.length && !hit; i++) {
    if (featureContains_(feats[i], lon, lat)) hit = feats[i];
  }
  for (var k = 0; k < feats.length && !hit; k++) {   // in case coordinates come back lat,lon
    if (featureContains_(feats[k], lat, lon)) hit = feats[k];
  }
  if (!hit) return null; // no exact polygon: let the MVS route / admin alert handle it
  var p = hit.properties || {};
  var code = String(p.evc || p.EVC || '').trim();
  if (!code) return null;
  code = EVC_MOSAIC[code] || code;
  var name = String(p.x_evcname || '').split('/')[0].replace(/\s+Aggregate$/i, '').trim();
  return { code: code, name: name, bioregion: p.bioregion || '' };
}

function wfsFeatures_(bbox) {
  var url = EVC_WFS + '?service=WFS&version=1.1.0&request=GetFeature' +
      '&typeName=open-data-platform:nv2005_evcbcs&srsName=EPSG:4326&outputFormat=application/json' +
      '&bbox=' + bbox.join(',');
  var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) return [];
  var txt = res.getContentText();
  if (/^\s*</.test(txt)) return [];
  try { return JSON.parse(txt).features || []; } catch (e) { return []; }
}

/** GeoJSON Polygon/MultiPolygon contains (x=lon, y=lat)? Even-odd rule, holes respected. */
function featureContains_(f, x, y) {
  var g = f && f.geometry;
  if (!g) return false;
  var polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  return polys.some(function (rings) {
    var inside = false;
    rings.forEach(function (ring) { if (ringContains_(ring, x, y)) inside = !inside; });
    return inside;
  });
}

function ringContains_(ring, x, y) {
  var c = false;
  for (var i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    var xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) c = !c;
  }
  return c;
}

/* ---------- sheet helpers ---------- */

function cols_(sh) {
  var need = ['timestamp','email','status','token','address','state','system','code','name','page',
              'confirmedAt','unsubscribedAt','sentAt','draftedAt','needsListAt'];
  var out = {};
  need.forEach(function (n) { out[n] = ensureColumn_(sh, n); });
  return out;
}

/** Stamp this person's every row for the same community, so resubmits aren't re-served. */
function stampSiblings_(sh, col, sub, field) {
  var data = sh.getDataRange().getValues();
  var now = new Date();
  for (var i = 1; i < data.length; i++) {
    var r = data[i];
    if (String(r[col.email - 1]).toLowerCase() === String(sub.email).toLowerCase() &&
        String(r[col.system - 1]) === String(sub.system) &&
        String(r[col.code - 1]) === String(sub.code) &&
        !r[col[field] - 1]) {
      sh.getRange(i + 1, col[field]).setValue(now);
    }
  }
}

function ensureColumn_(sh, name) {
  var lastCol = Math.max(sh.getLastColumn(), 1);
  var head = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  var idx = head.indexOf(name);
  if (idx >= 0) return idx + 1;
  var c = lastCol + 1;
  sh.getRange(1, c).setValue(name);
  return c;
}

/* ---------- admin notices ---------- */

function notifyNeedsList_(sub, key) {
  var lookup = {
    RE: 'https://apps.des.qld.gov.au/regional-ecosystems/details/?re=' + encodeURIComponent(sub.code),
    PCT: 'https://vegetation.bionet.nsw.gov.au/'
  }[sub.system] || '';
  sendAsGS_(FULFIL.ADMIN, 'FMNP: list needed — ' + sub.system + ' ' + sub.code + (sub.state ? ' (' + sub.state + ')' : ''),
      'A confirmed subscriber is waiting on a planting list we don\'t have yet.\n\n' +
      'Community: ' + sub.system + ' ' + sub.code + (sub.name ? ' — ' + sub.name : '') + '\n' +
      (sub.evc ? 'EVC:       ' + sub.evc.code + (sub.evc.name ? ' — ' + sub.evc.name : '') +
                 (sub.evc.bioregion ? ' (' + sub.evc.bioregion + ')' : '') + '\n' : '') +
      'Address:   ' + (sub.address || '(none)') + '\n' +
      (lookup ? 'Reference: ' + lookup + '\n' : '') +
      '\nAdd lists/' + key + '.json to the repo (copy an existing list for the shape).\n' +
      'Set "reviewed": true once you\'re happy and it sends automatically to everyone waiting\n' +
      '(within 15 min of the push going live). Leave it false to get a draft to check first.\n',
    { name: 'FMNP fulfilment' });
}

function notifyDraft_(sub, key, subject) {
  sendAsGS_(FULFIL.ADMIN, 'FMNP: draft ready to check — ' + sub.system + ' ' + sub.code,
      'A planting-list draft is in Gmail Drafts: "' + subject + '"\n' +
      'To: ' + sub.email + '\nAddress: ' + (sub.address || '(none)') + '\n\n' +
      'The list (lists/' + key + '.json) isn\'t marked reviewed yet. Check it, send the draft,\n' +
      'then set "reviewed": true so future requests for this community send themselves.\n',
    { name: 'FMNP fulfilment' });
}

/* ---------- email ---------- */

function composeList_(list, sub) {
  var place = shortPlace_(sub.address);
  var subject = 'Your indigenous planting list — ' + list.vegTitle + (place ? ', ' + place : '');
  // Reviewed lists are generic; "{place}" in the intro becomes the subscriber's suburb.
  var intro = String(list.intro || '');
  intro = place ? intro.replace(/\{place\}/g, place) : intro.replace(/ (in|at|near) \{place\}/g, '').replace(/\{place\}/g, 'your area');
  var meta = { vegTitle: list.vegTitle, vegSub: list.vegSub, intro: intro,
               address: sub.address || '',
               community: [list.system, list.code].filter(String).join(' '),
               location: [place, sub.state].filter(String).join(', '),
               offer: !!FULFIL.REGISTRY_OFFER &&
                      FULFIL.OFFER_STATES.indexOf(String(sub.state || '').toUpperCase()) !== -1 };
  return {
    subject: subject,
    html: buildListEmail_(meta, list.layers, sub.token),
    text: buildListText_(meta, list.layers, sub.token)
  };
}

/** "Norseman Street, East Victoria Park, Perth WA 6101" -> "East Victoria Park"; "Moulamein, New South Wales" -> "Moulamein". */
function shortPlace_(address) {
  var STATES = /^(VIC|NSW|QLD|WA|SA|TAS|NT|ACT|Victoria|New South Wales|Queensland|Western Australia|South Australia|Tasmania|Northern Territory|Australian Capital Territory|Australia)$/i;
  var STREET = /\b(St|Street|Rd|Road|Ave|Avenue|Ct|Court|Cres|Crescent|Dr|Drive|Pl|Place|Pde|Parade|Bvd|Blvd|Boulevard|Hwy|Highway|Ln|Lane|Tce|Terrace|Way|Cl|Close|Gr|Grove|Cct|Circuit)\b\.?$/i;
  var parts = String(address || '').split(',').map(function (s) {
      return s.trim().replace(/\s+(VIC|NSW|QLD|WA|SA|TAS|NT|ACT)(\s+\d{4})?$/i, '').replace(/\s+\d{4}$/, '');
    })
    .filter(function (s) { return s && !/^\d+$/.test(s) && !STATES.test(s); });
  if (parts.length && STREET.test(parts[0])) parts.shift();
  return parts[0] || '';
}

function buildListText_(meta, layers, token) {
  var rule = '——————————————————————————————';
  var out = ['FIND MY NATIVE PLANTS · a Gardener & Son project', rule, '',
             'Your ecological garden begins here.', '',
             'Vegetation: ' + meta.vegTitle + (meta.community ? ' (' + meta.community + ')' : '')];
  if (meta.location) out.push('Location: ' + meta.location);
  out.push('', meta.intro, '', 'YOUR INDIGENOUS PLANT PALETTE', '');
  layers.forEach(function (L) {
    out.push(L.layer.toUpperCase() + (L.note ? ' — ' + L.note : ''));
    L.plants.forEach(function (p) { out.push('  ' + p[0] + (p[1] ? ' — ' + p[1] : '')); });
    out.push('');
  });
  out.push(rule,
           'These species belong to your ground — grown in step with your soils,',
           'climate and wildlife for countless generations. Ask your local indigenous',
           'nursery for local-provenance stock.', '',
           (meta.offer ? 'SIX FREE PLANTS — ' + FULFIL.REGISTRY_OFFER + '\n' + FULFIL.OFFER_TERMS + '\n' + FULFIL.OFFER_URL
                       : 'When your garden is planted, register it:\nhttps://ecologicalregistry.org/?utm_source=fmnp&utm_medium=email&utm_campaign=planting-list'), '',
           'Gardener & Son · 140 Auburn Road, Hawthorn VIC 3122',
           'findmynativeplants.com.au', '',
           'You asked us for this planting list and confirmed your email. Unsubscribe: ' + unsubscribeUrl(token));
  return out.join('\n');
}

/**
 * Planting-list email in the Find My Ecological Garden house style (cream page, mono labels,
 * Abril Fatface headline, one cream card per layer, dark Registry band). Colours ride on
 * bgcolor attributes as well as CSS so Gmail keeps them.
 */
function buildListEmail_(meta, layers, token) {
  var green = '#3d4535', cream = '#fff0dc', card = '#faf3e2', muted = '#6b7263', sage = '#a8c285';
  var MONO = "font-family:'IBM Plex Mono','Courier New',Courier,monospace;";
  var SANS = "font-family:'IBM Plex Sans',Arial,sans-serif;";
  var SERIF = "font-family:'Abril Fatface',Georgia,'Times New Roman',serif;";
  var unsub = unsubscribeUrl(token);
  var registry = 'https://ecologicalregistry.org/?utm_source=fmnp&utm_medium=email&utm_campaign=planting-list';
  var label = function (t, c) {
    return '<div style="' + MONO + 'font-size:11px;letter-spacing:2px;text-transform:uppercase;color:' + (c || green) + ';line-height:1.5;">' + t + '</div>';
  };
  var metaRow = function (k, v) {
    return '<tr><td valign="top" style="width:96px;padding:4px 0;' + MONO + 'font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:' + muted + ';">' + k + '</td>' +
           '<td valign="top" style="padding:4px 0;' + SANS + 'font-size:15px;color:' + green + ';">' + v + '</td></tr>';
  };

  var cards = layers.map(function (L) {
    var rows = L.plants.map(function (p, i) {
      var last = i === L.plants.length - 1;
      return '<tr><td style="padding:9px 0;' + (last ? '' : 'border-bottom:1px solid rgba(61,69,53,0.14);') + '">' +
        '<span style="font:italic 15px Georgia,\'Times New Roman\',serif;color:' + green + ';">' + esc_(p[0]) + '</span>' +
        (p[1] ? '<span style="font:13px \'IBM Plex Sans\',Arial,sans-serif;color:' + muted + ';">&nbsp; ' + esc_(p[1]) + '</span>' : '') +
        '</td></tr>';
    }).join('');
    return '<tr><td style="padding:0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + card + '" style="background:' + card + ';">' +
      '<tr><td bgcolor="' + card + '" style="padding:14px 16px;">' +
      '<div style="' + MONO + 'font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:' + green + ';padding-bottom:' + (L.note ? '2' : '6') + 'px;">' + esc_(L.layer) + '</div>' +
      (L.note ? '<div style="' + SANS + 'font-size:13px;line-height:1.5;color:' + muted + ';padding-bottom:6px;">' + esc_(L.note) + '</div>' : '') +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">' + rows + '</table>' +
      '</td></tr></table></td></tr>';
  }).join('');

  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="color-scheme" content="light only">' +
    '<link href="https://fonts.googleapis.com/css2?family=Abril+Fatface&family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500&display=swap" rel="stylesheet"></head>' +
    '<body style="margin:0;padding:0;background:' + cream + ';">' +
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0;">Your indigenous plant palette for ' + esc_(meta.vegTitle) + '.</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + cream + '" style="background:' + cream + ';"><tr><td align="center" style="padding:32px 0;">' +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:' + cream + ';">' +
    '<tr><td style="padding:0 16px 16px 16px;border-bottom:1px solid ' + green + ';">' + label('Find My Native Plants') + label('A Gardener &amp; Son Project', muted) + '</td></tr>' +
    '<tr><td style="padding:24px 16px 6px 16px;' + SERIF + 'font-size:32px;line-height:1.2;color:' + green + ';">Your ecological garden begins here.</td></tr>' +
    '<tr><td style="padding:18px 16px 6px 16px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">' +
      metaRow('Vegetation', esc_(meta.vegTitle) + (meta.community ? ' &nbsp;<span style="color:' + muted + ';">(' + esc_(meta.community) + ')</span>' : '')) +
      (meta.location ? metaRow('Location', esc_(meta.location)) : '') +
    '</table></td></tr>' +
    '<tr><td style="padding:18px 16px 0 16px;font-family:Georgia,\'Times New Roman\',serif;font-size:15px;line-height:1.6;color:' + green + ';">' + esc_(meta.intro) + '</td></tr>' +
    '<tr><td style="padding:26px 16px 4px 16px;">' + label('Your indigenous plant palette') + '</td></tr>' +
    '<tr><td style="padding:4px 16px 16px 16px;' + SANS + 'font-size:13px;line-height:1.5;color:' + muted + ';">Grouped by the layer each plant fills. Ask your local indigenous nursery for local-provenance stock.</td></tr>' +
    cards +
    '<tr><td style="padding:26px 16px 0 16px;font-family:Georgia,\'Times New Roman\',serif;font-size:15px;line-height:1.6;color:' + muted + ';">These species belong to your ground — grown in step with your soils, climate and wildlife for countless generations.</td></tr>' +
    '<tr><td style="padding:34px 0 0 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + green + '" style="background:' + green + ';"><tr><td bgcolor="' + green + '" style="padding:30px 16px;">' +
      label('The Ecological Registry', sage) +
      '<div style="' + SERIF + 'font-size:26px;line-height:1.2;color:' + cream + ';padding:12px 0 10px 0;">Put your garden on the map.</div>' +
      '<div style="' + SANS + 'font-size:14px;line-height:1.6;color:' + cream + ';padding-bottom:22px;">When your indigenous garden is planted, register it. Each registered garden becomes part of a living map of restored ground across Australia — evidence that the landscape is being rebuilt, one plot at a time.</div>' +
      (meta.offer ? '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 22px 0;"><tr>' +
        '<td style="border-left:3px solid ' + sage + ';padding:4px 0 4px 14px;">' +
        '<div style="' + MONO + 'font-size:11px;letter-spacing:2px;text-transform:uppercase;color:' + sage + ';padding-bottom:4px;">Six free plants</div>' +
        '<div style="' + SANS + 'font-size:15px;line-height:1.5;color:' + cream + ';">' + esc_(FULFIL.REGISTRY_OFFER) + '</div>' +
        '<div style="' + SANS + 'font-size:13px;line-height:1.5;color:' + cream + ';padding-top:6px;">' + esc_(FULFIL.OFFER_TERMS) + '</div></td></tr></table>' : '') +
      '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="' + sage + '" style="padding:14px 30px;">' +
      '<a href="' + (meta.offer ? FULFIL.OFFER_URL : registry) + '" style="' + MONO + 'font-size:12px;letter-spacing:1.5px;text-transform:uppercase;color:' + green + ';text-decoration:none;display:inline-block;">' + (meta.offer ? 'Register my garden' : 'Register your garden') + ' &rarr;</a>' +
      '</td></tr></table></td></tr></table></td></tr>' +
    '<tr><td style="padding:26px 16px 4px 16px;' + MONO + 'font-size:11px;letter-spacing:1px;color:' + muted + ';">Gardener &amp; Son &nbsp;·&nbsp; 140 Auburn Road, Hawthorn VIC 3122</td></tr>' +
    '<tr><td style="padding:0 16px;' + MONO + 'font-size:11px;letter-spacing:1px;"><a href="https://findmynativeplants.com.au" style="color:' + green + ';text-decoration:none;">findmynativeplants.com.au</a></td></tr>' +
    '<tr><td style="padding:16px 16px 0 16px;' + MONO + 'font-size:10px;letter-spacing:0.5px;line-height:1.6;color:' + muted + ';">You asked us for this planting list and confirmed your email. ' +
      '<a href="' + unsub + '" style="color:' + muted + ';">Unsubscribe</a>.</td></tr>' +
    '</table></td></tr></table></body></html>';
}

function esc_(s) {
  return String(s).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
  });
}
