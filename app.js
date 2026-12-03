"use strict";
/* ¿Va a haber bici? · app en vivo de pronóstico y rebalanceo de Ecobici */

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pct = (p) => `${Math.round(p * 100)}%`;
const fmt = (n) => Number(n).toLocaleString("es-MX");

const D = { est: [], porId: {}, porNombre: {}, seg: {}, pulso: null, resumen: null, vivo: null, vivoPorId: {}, desem: null, limPulso: 1 };
const TIPOS = ["laborable", "sabado", "domingo_festivo"];
const CAT = ["#0b0b0b", "#e34948", "#2a78d6", "#898781", "#eda100", "#1baf7a", "#6250d6", "#eb6834"];
const DIV = ["#a8221f", "#e34948", "#f3a5a3", "#d6d5cf", "#9ec5f4", "#2a78d6", "#104281"];
const NOMBRES_MODELO = {
  perfil: "Perfil histórico", semana_pasada: "Semana pasada", persistencia: "Última hora",
  boosting: "Gradient boosting", gru_ciudad: "GRU de ciudad", gru_estacion: "GRU por estación",
};

let mapa, capaRutas, capaViaje, capaArcos, renderer;
const marcadores = {};
let tab = "vivo", modoColor = "riesgo", modoPulso = "flujo", seleccion = null;
let horaPulso = 8, reproduciendo = null;
let viaje = { origen: null, destino: null }, encuadreViaje = "";
const graficas = {};

/* ------------------------------------------------------------------ utilidades */
function hex(h) { h = h.replace("#", ""); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); }
function mezcla(a, b, f) { const A = hex(a), B = hex(b); return `rgb(${A.map((v, k) => Math.round(v + (B[k] - v) * f)).join(",")})`; }
function divergente(x) {
  x = Math.max(-1, Math.min(1, x));
  const p = ((x + 1) / 2) * (DIV.length - 1), i = Math.floor(p), f = p - i;
  return mezcla(DIV[i], DIV[Math.min(i + 1, DIV.length - 1)], f);
}
function distanciaM(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

/* Cadena de nacimiento y muerte (la misma que src/riesgo.py).
   Estado = bicis ancladas de 0 a n. Sale una bici con tasa mu, llega una con tasa nu.
   Se resuelve con uniformización: p(T) = Σ Poisson(k; ΛT) · p0 · U^k. */
function cadena(b, n, segmentos) {
  n = Math.max(0, n | 0);
  let p = new Float64Array(n + 1);
  p[Math.max(0, Math.min(b, n))] = 1;
  for (const [dur, mu, nu] of segmentos) {
    if (dur <= 0 || n === 0) continue;
    const L = Math.max(mu + nu, 1e-9), lt = L * dur, fb = mu / L, fs = nu / L;
    const K = Math.ceil(lt + 8 * Math.sqrt(lt + 1) + 12);
    let w = Math.exp(-lt), q = p, acc = p.map((x) => x * w);
    for (let k = 1; k <= K; k++) {
      const r = new Float64Array(n + 1);
      for (let x = 0; x <= n; x++) {
        const baja = x > 0 ? fb : 0, sube = x < n ? fs : 0;
        r[x] += q[x] * (1 - baja - sube);
        if (x > 0) r[x - 1] += q[x] * baja;
        if (x < n) r[x + 1] += q[x] * sube;
      }
      q = r; w *= lt / k;
      for (let x = 0; x <= n; x++) acc[x] += w * q[x];
    }
    p = acc;
  }
  return p;
}
/** Minutos entre la foto del feed y ahora (el estado de la estación es de esa foto). */
function minutosDesdeFeed() {
  if (!D.vivo) return 0;
  return Math.max(0, Math.min(20, (Date.now() - new Date(D.vivo.hora_feed).getTime()) / 60000));
}
/** Tramos de hora reloj desde la foto del feed hasta `min` minutos después, con las tasas [hora actual, siguiente, otra]. */
function tramos(v, min) {
  const g = new Date(D.vivo.hora_feed);
  let resto = min / 60, k = 0, disp = 1 - g.getMinutes() / 60;
  const out = [];
  while (resto > 1e-9 && k < v.s.length) { const d = Math.min(resto, disp); out.push([d, v.s[k], v.l[k]]); resto -= d; k++; disp = 1; }
  if (resto > 1e-9) out.push([resto, v.s[v.s.length - 1], v.l[v.l.length - 1]]);
  return out;
}
async function json(n) {
  try { const r = await fetch(`data/${n}.json?v=${Date.now()}`); return r.ok ? await r.json() : null; }
  catch (e) { return null; }
}

/* ------------------------------------------------------------------ arranque */
async function iniciar() {
  Chart.defaults.font.family = css("--f-ui");
  Chart.defaults.color = css("--tinta-2");
  const [est, seg, pulso, resumen] = await Promise.all(["estaciones", "segmentos", "pulso", "resumen"].map(json));
  D.est = est || []; D.seg = seg || {}; D.pulso = pulso; D.resumen = resumen;
  D.est.forEach((e, i) => { e.i = i; D.porId[e.id] = e; D.porNombre[e.nombre.toLowerCase()] = e; });
  if (D.pulso) {
    const todos = D.pulso.neto.flat().filter((x) => x != null).map(Math.abs).sort((a, b) => a - b);
    D.limPulso = todos[Math.floor(todos.length * 0.97)] || 1;
  }
  crearMapa();
  $("#lista-estaciones").innerHTML = D.est.map((e) => `<option value="${esc(e.nombre)}">`).join("");
  conectarUI();
  const inicial = location.hash.replace("#", "");
  const q = new URLSearchParams(location.search);
  const buscar = (x) => D.porId[x] || D.est.find((e) => e.codigo === x);
  if (q.get("hora")) { horaPulso = Math.max(0, Math.min(23, +q.get("hora") || 0)); $("#pulso-slider").value = horaPulso; }
  if (q.get("estacion") && buscar(q.get("estacion"))) seleccion = buscar(q.get("estacion"));
  if (q.get("o") && buscar(q.get("o"))) {
    viaje = { origen: buscar(q.get("o")), destino: q.get("d") ? buscar(q.get("d")) || null : null };
    $("#origen").value = viaje.origen.nombre;
    if (viaje.destino) $("#destino").value = viaje.destino.nombre;
    if (q.get("salgo")) $("#salgo").value = q.get("salgo");
    cambiarTab("viaje");
  } else if (["vivo", "viaje", "operador", "pulso", "atina"].includes(inicial)) cambiarTab(inicial);
  await refrescar();
  setInterval(refrescar, 60000);
  setInterval(pintarIndicador, 15000);
}

async function refrescar() {
  const [v, d] = await Promise.all([json("vivo"), json("desempeno")]);
  if (v) { D.vivo = v; D.vivoPorId = {}; v.estaciones.forEach((x) => (D.vivoPorId[x.id] = x)); }
  if (d) D.desem = d;
  pintarIndicador();
  pintarTab();
}

function pintarIndicador() {
  if (!D.vivo) { $("#actualizado").textContent = "Sin datos en vivo"; $("#indicador").classList.add("viejo"); return; }
  const feed = new Date(D.vivo.hora_feed);
  const min = Math.round((Date.now() - new Date(D.vivo.generado).getTime()) / 60000);
  const hh = feed.toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  $("#actualizado").innerHTML = `En vivo · ${hh}${min > 1 ? `<span class="hace"> · hace ${min} min</span>` : ""}`;
  $("#indicador").classList.toggle("viejo", min > 12);
}

/* ------------------------------------------------------------------ mapa */
function crearMapa() {
  mapa = L.map("mapa", { preferCanvas: true, zoomSnap: 0.5 });
  const esri = (capa) => L.tileLayer(`https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/${capa}/MapServer/tile/{z}/{y}/{x}`, {
    attribution: "Mapa base &copy; Esri, HERE, Garmin, &copy; colaboradores de OpenStreetMap", maxZoom: 16,
  });
  esri("World_Light_Gray_Base").addTo(mapa);
  esri("World_Light_Gray_Reference").addTo(mapa);
  renderer = L.canvas({ padding: 0.4 });
  capaArcos = L.layerGroup().addTo(mapa);
  capaRutas = L.layerGroup().addTo(mapa);
  capaViaje = L.layerGroup().addTo(mapa);
  D.est.forEach((e) => {
    const m = L.circleMarker([e.lat, e.lon], { renderer, radius: radio(e), weight: 1, color: css("--superficie"), fillOpacity: 0.95 });
    m.on("click", () => clicEstacion(e));
    m.bindTooltip(() => tooltip(e), { direction: "top", offset: [0, -6], opacity: 1 });
    m.addTo(mapa);
    marcadores[e.id] = m;
  });
  // Encuadre robusto: solo cuando el contenedor ya tiene tamaño real (carga en otra pestaña, celular, panel oculto)
  let encuadrado = false;
  const limites = D.est.length ? L.latLngBounds(D.est.map((e) => [e.lat, e.lon])) : null;
  const encuadre = () => {
    const r = mapa.getContainer().getBoundingClientRect();
    if (!limites || r.width < 80 || r.height < 80) return;
    mapa.invalidateSize();
    mapa.fitBounds(limites, { padding: [16, 16] });
    encuadrado = true;
  };
  mapa.setView([19.405, -99.165], 12.5);
  encuadre();
  new ResizeObserver(() => { mapa.invalidateSize(); if (!encuadrado) encuadre(); }).observe(mapa.getContainer());
  mapa.whenReady(() => mapa.on("zoomend", repintarMarcadores));
}
const escalaZoom = () => { const z = mapa && mapa._loaded ? mapa.getZoom() : 13; return Math.max(0.55, Math.min(1.7, 0.75 + (z - 13) * 0.3)); };
const radio = (e) => (2.6 + Math.sqrt(e.cap) * 0.55) * escalaZoom();

function tooltip(e) {
  const v = D.vivoPorId[e.id];
  const seg = D.seg[e.seg];
  let t = `<b>${esc(e.nombre)}</b>`;
  if (seg) t += `<br><span style="color:${seg.color}">●</span> ${esc(seg.nombre)}`;
  if (tab === "pulso" && D.pulso) {
    const n = D.pulso.neto[horaPulso][e.i] || 0;
    if (modoPulso === "markov") t += `<br>${e.markov >= 1 ? "Imán" : "Fuente"}: ${e.markov.toFixed(2)}× su capacidad`;
    else t += `<br>${n >= 0 ? "Llegan" : "Salen"} ${Math.abs(n).toFixed(1)} bicis de más a las ${horaPulso}:00`;
  } else if (v) {
    t += `<br>${v.b} bicis · ${v.d} lugares`;
    if (!v.ok) t += "<br>Fuera de servicio";
    else t += `<br>Se vacía: ${pct(v.pv)} · Se llena: ${pct(v.pl)} <span style="color:var(--tenue)">(próx. hora)</span>`;
  }
  return t;
}

function estiloRiesgo(e) {
  const v = D.vivoPorId[e.id];
  if (!v) return { fillColor: css("--neutro"), radius: radio(e) };
  if (!v.ok) return { fillColor: "transparent", color: css("--tenue"), weight: 1.5, radius: radio(e) };
  if (v.b === 0) return { fillColor: DIV[0], radius: radio(e) + 1 };
  if (v.d === 0) return { fillColor: DIV[6], radius: radio(e) + 1 };
  const x = v.pv >= v.pl ? -v.pv : v.pl;
  return { fillColor: divergente(x), radius: radio(e) + (Math.abs(x) > 0.5 ? 1.5 : 0) };
}
function estiloBicis(e) {
  const v = D.vivoPorId[e.id];
  if (!v) return { fillColor: css("--neutro"), radius: radio(e) };
  if (!v.ok) return { fillColor: "transparent", color: css("--tenue"), weight: 1.5, radius: radio(e) };
  const n = v.b + v.d;
  return { fillColor: divergente(n ? (v.d === 0 ? 1 : v.b === 0 ? -1 : (v.b / n) * 2 - 1) : 0), radius: radio(e) };
}
function estiloSegmento(e) {
  const s = D.seg[e.seg];
  return { fillColor: s ? s.color : css("--neutro"), radius: radio(e) };
}
function estiloPulso(e) {
  if (modoPulso === "segmento") return estiloSegmento(e);
  if (modoPulso === "markov") {
    const x = Math.log2(Math.max(e.markov, 1e-3)) / 2;
    return { fillColor: divergente(x), radius: radio(e) + Math.min(Math.abs(x) * 3, 4) };
  }
  const n = D.pulso.neto[horaPulso][e.i] || 0;
  return { fillColor: divergente(n / D.limPulso), radius: 2.5 + Math.min(Math.sqrt(Math.abs(n)) * 2.1, 13) };
}

function repintarMarcadores() {
  if (!mapa || !mapa._loaded) return;
  const sup = css("--superficie"), tinta = css("--tinta");
  D.est.forEach((e) => {
    let s;
    if (tab === "pulso" && D.pulso) s = estiloPulso(e);
    else if (tab === "vivo" && modoColor === "bicis") s = estiloBicis(e);
    else if (tab === "vivo" && modoColor === "segmento") s = estiloSegmento(e);
    else s = estiloRiesgo(e);
    const sel = seleccion && seleccion.id === e.id;
    marcadores[e.id].setStyle({ color: sel ? tinta : sup, weight: sel ? 3 : 1, fillOpacity: 0.95, ...s });
    marcadores[e.id].setRadius((s.radius || radio(e)) + (sel ? 2 : 0));
  });
}

/* ------------------------------------------------------------------ UI */
function conectarUI() {
  $$(".pestanas button").forEach((b) => b.addEventListener("click", () => cambiarTab(b.dataset.tab)));
  $$("#modo-color button").forEach((b) => b.addEventListener("click", () => {
    $$("#modo-color button").forEach((x) => x.classList.toggle("activo", x === b));
    modoColor = b.dataset.modo; pintarTab();
  }));
  $$("#modo-pulso button").forEach((b) => b.addEventListener("click", () => {
    $$("#modo-pulso button").forEach((x) => x.classList.toggle("activo", x === b));
    modoPulso = b.dataset.modo; pintarTab();
  }));
  ["camiones", "capacidad", "paradas"].forEach((id) => $(`#${id}`).addEventListener("input", pintarOperador));
  $("#salgo").addEventListener("input", pintarViaje);
  ["origen", "destino"].forEach((id) => $(`#${id}`).addEventListener("change", (ev) => {
    const e = D.porNombre[ev.target.value.trim().toLowerCase()];
    if (e) { viaje[id] = e; pintarViaje(); }
  }));
  $("#pulso-slider").addEventListener("input", (ev) => { horaPulso = +ev.target.value; pintarPulso(); });
  $("#play").addEventListener("click", () => {
    if (reproduciendo) { detenerPulso(); return; }
    $("#play").textContent = "Pausa";
    reproduciendo = setInterval(() => { horaPulso = (horaPulso + 1) % 24; $("#pulso-slider").value = horaPulso; pintarPulso(); }, 900);
  });
  // Clic en una fila de las listas (delegado: las listas se repintan cada minuto)
  $("#listas").addEventListener("click", (ev) => {
    const li = ev.target.closest("li[data-id]");
    const e = li && D.porId[li.dataset.id];
    if (e) { clicEstacion(e); mapa.setView([e.lat, e.lon], Math.max(mapa.getZoom(), 15)); }
  });
  $("#detalle").addEventListener("click", (ev) => {
    if (!ev.target.closest(".cerrar")) return;
    seleccion = null; $("#detalle").classList.add("oculto"); repintarMarcadores();
  });
}
function detenerPulso() {
  clearInterval(reproduciendo); reproduciendo = null; $("#play").textContent = "Reproducir";
}

function cambiarTab(t) {
  tab = t;
  $$(".pestanas button").forEach((b) => b.setAttribute("aria-selected", b.dataset.tab === t));
  $$(".panel section").forEach((s) => (s.hidden = s.dataset.panel !== t));
  if (t !== "pulso" && reproduciendo) detenerPulso();
  capaRutas.clearLayers(); capaViaje.clearLayers(); capaArcos.clearLayers();
  encuadreViaje = "";
  setTimeout(() => mapa.invalidateSize(), 50);
  pintarTab();
}

function pintarTab() {
  if (tab === "vivo") pintarVivo();
  else if (tab === "viaje") pintarViaje();
  else if (tab === "operador") pintarOperador();
  else if (tab === "pulso") pintarPulso();
  else if (tab === "atina") pintarAtina();
  repintarMarcadores();
}

function clicEstacion(e) {
  if (tab === "viaje") {
    if (!viaje.origen || viaje.destino) { viaje = { origen: e, destino: null }; $("#origen").value = e.nombre; $("#destino").value = ""; }
    else { viaje.destino = e; $("#destino").value = e.nombre; }
    pintarViaje();
    return;
  }
  if (tab !== "vivo") cambiarTab("vivo");
  seleccion = e;
  pintarDetalle();
  repintarMarcadores();
  $("#detalle").scrollIntoView({ behavior: "smooth", block: "nearest" });
}

/* ------------------------------------------------------------------ EN VIVO */
function pintarVivo() {
  const v = D.vivo;
  if (!v) { $("#titular").textContent = "Esperando datos del motor en vivo…"; $("#kpis").innerHTML = ""; return; }
  const k = v.kpis;
  const abierto = v.sistema_abierto !== false;
  $("#cerrado").innerHTML = abierto ? "" :
    `<div class="aviso"><b>Ecobici está cerrado</b>El servicio es de 05:00 a 00:30. Mientras tanto el feed marca las estaciones sin bicis. El pronóstico vuelve con la primera foto de la mañana.</div>`;
  $("#titular").innerHTML = abierto
    ? `${fmt(k.vacias)} estaciones están sin bicis. <em>${fmt(k.riesgo_vaciar)} más</em> probablemente se vacíen en la próxima hora y <em class="azul">${fmt(k.riesgo_llenar)}</em> se llenen.`
    : "Ahora no hay servicio.";
  const tile = (val, txt, color, ancho) =>
    `<div class="kpi${ancho ? " ancho" : ""}"><div class="v">${val}</div><div class="t">${color ? `<i style="background:${color}"></i>` : ""}${txt}</div></div>`;
  $("#kpis").innerHTML =
    tile(fmt(k.bicis_disponibles), "bicis disponibles") +
    tile(fmt(k.salidas_proxima_hora), "salidas en la próxima hora") +
    tile(fmt(k.vacias), "sin bicis ahora", DIV[0]) +
    tile(fmt(k.llenas), "sin lugares ahora", DIV[6]) +
    (abierto ? `<div class="kpi ancho"><div class="frase-kpi">Si nadie mueve bicis, en las próximas 2 horas se perderían
      <b>~${fmt(Math.round(k.perdidos_2h_sin_rebalanceo))} viajes</b> por estaciones vacías o llenas. Con 3 camiones siguiendo el plan se salvan
      <b>~${fmt(Math.round(k.salvados_plan_3_camiones))}</b>.${v.horas_de_historia_real < 3 ? " <span style='color:var(--tenue)'>(Pocas horas de historia del feed todavía: el modelo se apoya en el perfil.)</span>" : ""}</div></div>` : "");

  $("#leyenda-vivo").innerHTML = modoColor === "segmento"
    ? Object.values(D.seg).map((s) => `<span><i style="background:${s.color}"></i>${esc(s.nombre)}</span>`).join("")
    : `<div style="width:100%"><div class="rampa" style="background:linear-gradient(90deg,${DIV.join(",")})"></div>
       <div class="rampa-etq"><span>${modoColor === "riesgo" ? "se vacía" : "sin bicis"}</span><span>${modoColor === "riesgo" ? "estable" : "a la mitad"}</span><span>${modoColor === "riesgo" ? "se llena" : "sin lugares"}</span></div></div>
       <span><i style="background:transparent;border:1.5px solid var(--tenue)"></i>fuera de servicio</span>`;

  const f = Math.min(1, new Date(v.hora_feed).getMinutes() / 60);
  const filas = (lista, campo) => lista.map((x) => {
    const e = D.porId[x.id];
    const color = campo === "pv" ? DIV[1] : DIV[5];
    const sub = campo === "pv" ? `${x.b} ${x.b === 1 ? "bici" : "bicis"} ahora · salen ~${(x.s[0] * (1 - f) + x.s[1] * f).toFixed(0)} en 1 h`
      : `${x.d} ${x.d === 1 ? "lugar" : "lugares"} ahora · llegan ~${(x.l[0] * (1 - f) + x.l[1] * f).toFixed(0)} en 1 h`;
    return `<li data-id="${esc(x.id)}"><span class="n">${esc(e ? e.nombre : x.id)}</span><span class="p">${pct(x[campo])}</span>
      <span class="barrita"><b style="width:${x[campo] * 100}%;background:${color}"></b></span><span class="s">${sub}</span></li>`;
  }).join("");
  const vac = v.estaciones.filter((x) => x.ok && x.b > 0 && D.porId[x.id]).sort((a, b) => b.pv - a.pv).slice(0, 8);
  const lle = v.estaciones.filter((x) => x.ok && x.d > 0 && D.porId[x.id]).sort((a, b) => b.pl - a.pl).slice(0, 8);
  $("#lista-vaciar").innerHTML = filas(vac, "pv") || `<li class="vacio">Nada que mostrar por ahora.</li>`;
  $("#lista-llenar").innerHTML = filas(lle, "pl") || `<li class="vacio">Nada que mostrar por ahora.</li>`;
  if (seleccion) pintarDetalle();
}

function pintarDetalle() {
  const e = seleccion, cont = $("#detalle");
  if (!e) { cont.classList.add("oculto"); return; }
  const v = D.vivoPorId[e.id];
  cont.classList.remove("oculto");
  const seg = D.seg[e.seg];
  const tipo = D.vivo ? D.vivo.tipo_dia ?? 0 : 0;
  const perfil = e.perfil[TIPOS[tipo]];
  const h0 = D.vivo ? parseInt(D.vivo.horas_pronostico[0], 10) : new Date().getHours();
  let anclajes = "";
  if (v) {
    anclajes = `<div class="anclajes" aria-label="${v.b} bicis, ${v.dis} descompuestas, ${v.d} lugares">` +
      "<span class='bici'></span>".repeat(v.b) + "<span class='rota'></span>".repeat(v.dis) + "<span></span>".repeat(v.d) + "</div>" +
      `<div class="conteo"><b>${v.b}</b> bicis · <b>${v.d}</b> lugares${v.dis ? ` · ${v.dis} descompuestas` : ""}</div>`;
  }
  const normalS = perfil.s[h0] ?? 0, normalL = perfil.l[h0] ?? 0;
  let frase = "";
  if (v) {
    const ds = v.s[0] - normalS, dl = v.l[0] - normalL;
    frase = `A esta hora normalmente salen <b>${normalS.toFixed(1)}</b> y llegan <b>${normalL.toFixed(1)}</b> bicis. ` +
      `El modelo espera <b>${v.s[0].toFixed(1)}</b> salidas y <b>${v.l[0].toFixed(1)}</b> llegadas` +
      (Math.abs(ds) + Math.abs(dl) > 0.6 ? ` (${ds + dl > 0 ? "más movimiento" : "menos movimiento"} de lo normal hoy).` : ".");
  }
  const markov = e.markov >= 1.5 ? `Es un <b>imán</b>: si nadie moviera bicis, acumularía ${e.markov.toFixed(1)}× su capacidad.`
    : e.markov <= 0.67 ? `Es una <b>fuente</b>: si nadie moviera bicis, se quedaría con ${pct(e.markov)} de lo que le toca.` : "";
  cont.innerHTML = `<button class="cerrar" aria-label="Cerrar">×</button>
    ${seg ? `<span class="chip"><i style="background:${seg.color}"></i>${esc(seg.nombre)}</span>` : ""}
    <h4>${esc(e.nombre)}</h4>
    ${anclajes}
    ${v && v.ok ? `<div class="dos">
      <div class="prob"><div class="v" style="color:var(--vaciar-fuerte)">${pct(v.pv)}</div><div class="t">se queda sin bicis en algún momento de la próxima hora · ${pct(v.pv2)} en 2 h</div></div>
      <div class="prob"><div class="v" style="color:var(--llenar-fuerte)">${pct(v.pl)}</div><div class="t">se queda sin lugares en algún momento de la próxima hora · ${pct(v.pl2)} en 2 h</div></div>
    </div>` : v ? `<p class="frase">Fuera de servicio en este momento.</p>` : ""}
    <div class="lienzo"><canvas id="graf-estacion" height="180"></canvas></div>
    <p class="frase">${frase} ${markov}</p>`;

  const horas = [...Array(24).keys()];
  const pron = (arr) => horas.map((h) => { const k = (h - h0 + 24) % 24; return k < 3 && v ? arr[k] : null; });
  graficas.estacion?.destroy();
  graficas.estacion = new Chart($("#graf-estacion"), {
    type: "line",
    data: {
      labels: horas.map((h) => `${h}`),
      datasets: [
        { label: "salen (normal)", data: perfil.s, borderColor: DIV[1], borderDash: [4, 3], borderWidth: 1.6, pointRadius: 0, tension: 0.3 },
        { label: "llegan (normal)", data: perfil.l, borderColor: DIV[5], borderDash: [4, 3], borderWidth: 1.6, pointRadius: 0, tension: 0.3 },
        { label: "salen (pronóstico)", data: v ? pron(v.s) : [], borderColor: DIV[1], backgroundColor: DIV[1], pointRadius: 4.5, showLine: false },
        { label: "llegan (pronóstico)", data: v ? pron(v.l) : [], borderColor: DIV[5], backgroundColor: DIV[5], pointRadius: 4.5, showLine: false },
      ],
    },
    options: opcionesGrafica({ ahora: h0, yTitulo: "bicis por hora" }),
    plugins: [lineaAhora],
  });
}

const lineaAhora = {
  id: "ahora",
  afterDraw(c) {
    const h = c.options.plugins.ahora?.x;
    if (h == null) return;
    const x = c.scales.x.getPixelForValue(h + (D.vivo ? new Date(D.vivo.hora_feed).getMinutes() / 60 : 0));
    const { top, bottom } = c.chartArea, ctx = c.ctx;
    ctx.save(); ctx.strokeStyle = css("--tinta"); ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
    ctx.fillStyle = css("--tinta"); ctx.font = `800 10px ${css("--f-ui")}`; ctx.fillText("AHORA", x + 4, top + 10); ctx.restore();
  },
};
/** Línea vertical punteada en x = valor (para el piso del azar). */
const lineaPiso = {
  id: "piso",
  afterDraw(c) {
    const o = c.options.plugins.piso;
    if (!o || o.x == null) return;
    const x = c.scales.x.getPixelForValue(o.x);
    const { top, bottom } = c.chartArea, ctx = c.ctx;
    ctx.save(); ctx.strokeStyle = css("--tinta"); ctx.lineWidth = 1.5; ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, bottom); ctx.stroke();
    ctx.fillStyle = css("--tinta"); ctx.font = `800 10px ${css("--f-ui")}`; ctx.textAlign = "right";
    ctx.fillText(o.texto, x - 5, bottom - 6); ctx.restore();
  },
};

function opcionesGrafica({ ahora = null, yTitulo = "", leyenda = true } = {}) {
  const tinta2 = css("--tinta-2"), rej = css("--rejilla");
  return {
    responsive: true, animation: false, interaction: { mode: "index", intersect: false },
    plugins: {
      legend: { display: leyenda, align: "start", labels: { color: tinta2, boxWidth: 14, boxHeight: 2, font: { size: 11, weight: 600 } } },
      tooltip: { backgroundColor: css("--superficie"), titleColor: css("--tinta"), bodyColor: tinta2, borderColor: css("--tinta"), borderWidth: 1, cornerRadius: 0 },
      ahora: { x: ahora },
    },
    scales: {
      x: { ticks: { color: tinta2, maxTicksLimit: 12, font: { size: 11 } }, grid: { display: false }, border: { color: css("--tinta") } },
      y: { beginAtZero: true, ticks: { color: tinta2, font: { size: 11 } }, grid: { color: rej }, border: { display: false },
        title: { display: !!yTitulo, text: yTitulo, color: tinta2, font: { size: 11 } } },
    },
  };
}

/* ------------------------------------------------------------------ VIAJE */
function pintarViaje() {
  $("#salgo-txt").textContent = `${$("#salgo").value} min`;
  capaViaje.clearLayers();
  const { origen: o, destino: d } = viaje;
  const out = $("#resultado-viaje");
  if (!D.vivo) { out.innerHTML = `<p class="nota">Esperando datos en vivo…</p>`; return; }
  if (!o) { out.innerHTML = ""; return; }
  if (D.vivo.sistema_abierto === false) { out.innerHTML = `<div class="aviso"><b>Ecobici está cerrado</b>El servicio es de 05:00 a 00:30.</div>`; return; }
  const salgo = +$("#salgo").value, ya = minutosDesdeFeed();
  // P(haya al menos una bici a los `min` minutos) y P(haya al menos un lugar), con la cadena de nacimiento y muerte
  const pBici = (e, min) => { const v = D.vivoPorId[e.id]; if (!v || !v.ok) return 0; return 1 - cadena(v.b, v.b + v.d, tramos(v, min + ya))[0]; };
  const pLugar = (e, min) => { const v = D.vivoPorId[e.id]; if (!v || !v.ok) return 0; const n = v.b + v.d; return 1 - cadena(v.b, n, tramos(v, min + ya))[n]; };
  const marca = (e) => L.circleMarker([e.lat, e.lon], { radius: 11, color: css("--tinta"), weight: 3, fill: false }).addTo(capaViaje);
  marca(o);
  const po = pBici(o, salgo);
  const cercanas = (e, f, excluir) => D.est.filter((x) => x.id !== e.id && x.id !== excluir && distanciaM(x, e) < 450)
    .map((x) => ({ e: x, p: f(x), m: Math.round(distanciaM(x, e) / 75) })).sort((a, b) => b.p - a.p).slice(0, 2);
  let html = `<div class="tarjeta"><span class="etq">Bici en ${esc(o.nombre)} en ${salgo} min</span><div class="grande">${pct(po)}</div>`;
  const altO = cercanas(o, (x) => pBici(x, salgo + Math.round(distanciaM(x, o) / 75)));
  if (po < 0.85 && altO.length) html += altO.map((a) => `<p class="alterna">Alternativa: <b>${esc(a.e.nombre)}</b>, a ${a.m} min caminando: ${pct(a.p)}</p>`).join("");
  html += "</div>";
  if (d) {
    marca(d);
    const dist = distanciaM(o, d);
    const v = D.resumen?.viaje || { min_fijos: 3, min_por_km: 4.5 };
    const dur = Math.max(3, Math.round(v.min_fijos + (v.min_por_km * dist) / 1000));
    const pd = pLugar(d, salgo + dur);
    const total = po * pd;
    const veredicto = total >= 0.85 ? "Ve tranquilo." : total >= 0.6 ? "Probablemente sí, pero con ojo." : "Mejor ten un plan B.";
    const altD = cercanas(d, (x) => pLugar(x, salgo + dur), o.id);
    html += `<div class="tarjeta"><span class="etq">Lugar en ${esc(d.nombre)} al llegar (~${dur} min de viaje)</span><div class="grande">${pct(pd)}</div>`;
    if (pd < 0.85 && altD.length) html += altD.map((a) => `<p class="alterna">Alternativa: <b>${esc(a.e.nombre)}</b>, a ${a.m} min caminando: ${pct(a.p)}</p>`).join("");
    html += `</div><div class="tarjeta final"><span class="etq">Las dos cosas</span><div class="grande">${pct(total)}</div><div class="veredicto">${veredicto}</div>
      <p class="nota" style="margin:6px 0 0">${(dist / 1000).toFixed(1)} km. El tiempo de viaje sale de la duración promedio de los viajes reales a esa distancia. Supongo que lo que pasa en el origen y en el destino es independiente.</p></div>`;
    L.polyline([[o.lat, o.lon], [d.lat, d.lon]], { color: css("--tinta"), weight: 3, dashArray: "6 7", opacity: 0.85 }).addTo(capaViaje);
    const clave = `${o.id}>${d.id}`;
    if (clave !== encuadreViaje) { mapa.fitBounds(L.latLngBounds([[o.lat, o.lon], [d.lat, d.lon]]).pad(0.6)); encuadreViaje = clave; }
  } else {
    html += `<p class="nota">Ahora elige el destino.</p>`;
  }
  out.innerHTML = html;
}

/* ------------------------------------------------------------------ OPERADOR */
function objetivo(curva, b) {
  const min = Math.min(...curva), tol = min + 0.02;
  let mejor = b, dist = Infinity;
  curva.forEach((c, i) => { if (c <= tol && Math.abs(i - b) < dist) { dist = Math.abs(i - b); mejor = i; } });
  return mejor;
}

/** Mismo algoritmo voraz que src/en_vivo.py (_armar_rutas). */
function armarRutas(recoger, dejar, camiones, capacidad, paradas, puntuar) {
  const rutas = [];
  let salvado = 0;
  const estado = {}; // bicis simuladas tras cada parada
  const bAct = (v) => estado[v.id] ?? v.b;
  for (let c = 0; c < camiones && recoger.length && dejar.length; c++) {
    const ruta = [];
    let carga = 0, pos = null;
    while (ruta.length < paradas) {
      const lista = carga === 0 ? recoger : dejar;
      if (!lista.length) break;
      let k = 0;
      if (pos) { let best = -Infinity; lista.forEach((x, i) => { const s = puntuar(x, distanciaM(pos, D.porId[x.id])); if (s > best) { best = s; k = i; } }); }
      const x = lista[k], v = D.vivoPorId[x.id], antes = bAct(v);
      let n, despues;
      if (carga === 0) { n = Math.min(x.n, capacidad); despues = Math.max(antes - n, 0); carga = n; }
      else { n = Math.min(x.n, carga); despues = Math.min(antes + n, v.curva.length - 1); carga -= n; }
      salvado += (v.curva[antes] ?? 0) - (v.curva[despues] ?? 0);
      estado[v.id] = despues;
      ruta.push({ id: x.id, accion: despues < antes ? "recoger" : "dejar", bicis: n });
      x.n -= n; if (x.n <= 0) lista.splice(k, 1);
      pos = D.porId[x.id];
    }
    if (ruta.length) rutas.push(ruta);
  }
  return { rutas, salvado };
}

function planModelo(camiones, capacidad, paradas) {
  const recoger = [], dejar = [];
  D.vivo.estaciones.forEach((v) => {
    if (!v.ok || !v.curva || !v.curva.length || !D.porId[v.id]) return;
    const m = objetivo(v.curva, v.b), ben = v.curva[v.b] - v.curva[m];
    if (ben < 0.05) return;
    if (m > v.b) dejar.push({ id: v.id, n: m - v.b, ben });
    else if (m < v.b) recoger.push({ id: v.id, n: v.b - m, ben });
  });
  recoger.sort((a, b) => b.ben - a.ben); dejar.sort((a, b) => b.ben - a.ben);
  return armarRutas(recoger, dejar, camiones, capacidad, paradas, (x, d) => x.ben / (0.5 + d / 1000));
}

function planRegla(camiones, capacidad, paradas) {
  const recoger = [], dejar = [];
  D.vivo.estaciones.forEach((v) => {
    if (!v.ok || !v.curva || !v.curva.length || !D.porId[v.id]) return;
    const n = v.b + v.d; if (!n) return;
    const f = v.b / n, meta = Math.round(n / 2);
    if (f < 0.2) dejar.push({ id: v.id, n: meta - v.b, urg: 0.2 - f });
    else if (f > 0.8) recoger.push({ id: v.id, n: v.b - meta, urg: f - 0.8 });
  });
  recoger.sort((a, b) => b.urg - a.urg); dejar.sort((a, b) => b.urg - a.urg);
  return armarRutas(recoger, dejar, camiones, capacidad, paradas, (x, d) => (x.urg + 0.01) / (0.5 + d / 1000));
}

function pintarOperador() {
  const cam = +$("#camiones").value, cap = +$("#capacidad").value, par = +$("#paradas").value;
  $("#cam-txt").textContent = cam; $("#capc-txt").textContent = cap; $("#par-txt").textContent = par;
  capaRutas.clearLayers();
  if (!D.vivo) { $("#comparacion").innerHTML = `<p class="nota">Esperando datos en vivo…</p>`; $("#rutas").innerHTML = ""; return; }
  if (D.vivo.sistema_abierto === false) {
    $("#comparacion").innerHTML = `<div class="aviso" style="grid-column:span 2"><b>Ecobici está cerrado</b>No hay plan hasta que abra a las 05:00.</div>`;
    $("#rutas").innerHTML = ""; return;
  }
  const pm = planModelo(cam, cap, par), pr = planRegla(cam, cap, par);
  const perdidos = D.vivo.kpis.perdidos_2h_sin_rebalanceo;
  $("#comparacion").innerHTML =
    `<div class="kpi"><div class="v">${fmt(Math.round(pm.salvado))}</div><div class="t">viajes salvados con el modelo</div></div>
     <div class="kpi"><div class="v" style="color:var(--tenue)">${fmt(Math.round(pr.salvado))}</div><div class="t">con la regla del 20%</div></div>
     <p class="nota">Sin mover nada se perderían ~${fmt(Math.round(perdidos))} viajes en 2 horas. La regla del 20% manda camiones a las estaciones casi vacías o casi llenas sin ver la demanda. Las dos se califican con el mismo pronóstico, así que la comparación favorece al modelo por construcción.</p>`;
  const colores = CAT;
  $("#rutas").innerHTML = pm.rutas.map((r, c) => `<li><div class="cab"><i style="background:${colores[c % 8]}"></i>Camión ${c + 1}</div><ol>${r.map((p) =>
    `<li><span class="${p.accion}">${p.accion === "recoger" ? "Recoger" : "Dejar"} ${p.bicis}</span> en ${esc(D.porId[p.id]?.nombre)}</li>`).join("")}</ol></li>`).join("")
    || `<li class="vacio">Con estas condiciones no hay movimientos que valgan la pena.</li>`;
  pm.rutas.forEach((r, c) => {
    const pts = r.map((p) => [D.porId[p.id].lat, D.porId[p.id].lon]);
    L.polyline(pts, { color: colores[c % 8], weight: 4, opacity: 0.9 }).addTo(capaRutas);
    r.forEach((p, k) => {
      const e = D.porId[p.id];
      L.marker([e.lat, e.lon], { icon: L.divIcon({ className: "etiqueta-ruta", html: `${k + 1}`, iconSize: [22, 22] }) })
        .bindTooltip(`<b>Camión ${c + 1}, parada ${k + 1}</b><br>${p.accion === "recoger" ? "Recoger" : "Dejar"} ${p.bicis} bicis<br>${esc(e.nombre)}`)
        .addTo(capaRutas);
    });
  });
}

/* ------------------------------------------------------------------ PULSO */
function pintarPulso() {
  if (!D.pulso) return;
  const h = horaPulso;
  $("#pulso-hora").textContent = `${String(h).padStart(2, "0")}:00`;
  const neto = D.pulso.neto[h];
  const orden = neto.map((n, i) => [n, i]).filter(([n]) => n != null).sort((a, b) => a[0] - b[0]);
  const nombres = (arr) => arr.map(([, i]) => esc(D.est[i].nombre.split(" - ")[0])).join(", ");
  const sal = D.pulso.salidas_sistema[h];
  $("#pulso-texto").innerHTML = `A las ${h}:00 de un día laboral salen <b>~${fmt(Math.round(sal))}</b> bicis por hora en todo el sistema. ` +
    `Las que más se vacían: ${nombres(orden.slice(0, 3))}. Las que más se llenan: ${nombres(orden.slice(-3).reverse())}.`;

  graficas.pulso?.destroy();
  graficas.pulso = new Chart($("#graf-pulso"), {
    type: "bar",
    data: { labels: [...Array(24).keys()].map(String), datasets: [{ data: D.pulso.salidas_sistema,
      backgroundColor: D.pulso.salidas_sistema.map((_, i) => (i === h ? css("--tinta") : css("--rejilla"))), barPercentage: 0.85 }] },
    options: { ...opcionesGrafica({ leyenda: false, yTitulo: "salidas por hora" }), interaction: { mode: "nearest", intersect: true } },
  });

  capaArcos.clearLayers();
  if (modoPulso === "flujo") {
    const arcos = h >= 7 && h < 10 ? D.pulso.arcos.manana : h >= 17 && h < 20 ? D.pulso.arcos.tarde : null;
    if (arcos && arcos.length) {
      const max = arcos[0][2];
      const porCodigo = {};
      D.est.forEach((e) => (porCodigo[e.codigo] = e));
      arcos.slice(0, 160).forEach(([o, d, v]) => {
        const a = porCodigo[o], b = porCodigo[d];
        if (!a || !b) return;
        const mx = (a.lat + b.lat) / 2 + (b.lon - a.lon) * 0.18, my = (a.lon + b.lon) / 2 - (b.lat - a.lat) * 0.18;
        const pts = [];
        for (let t = 0; t <= 1.0001; t += 0.1) pts.push([(1 - t) ** 2 * a.lat + 2 * (1 - t) * t * mx + t * t * b.lat, (1 - t) ** 2 * a.lon + 2 * (1 - t) * t * my + t * t * b.lon]);
        L.polyline(pts, { color: css("--tinta"), weight: 0.6 + (v / max) * 3.2, opacity: 0.18 + (v / max) * 0.4, interactive: false, renderer }).addTo(capaArcos);
      });
    }
    $("#pulso-leyenda").innerHTML = `<div style="width:100%"><div class="rampa" style="background:linear-gradient(90deg,${DIV.join(",")})"></div>
      <div class="rampa-etq"><span>salen más de las que llegan</span><span>llegan más</span></div></div>
      ${arcos ? "<span>Líneas: los 160 recorridos más frecuentes de la " + (h < 12 ? "mañana" : "tarde") + "</span>" : ""}`;
    $("#pulso-explica").innerHTML = "";
  } else if (modoPulso === "markov") {
    $("#pulso-leyenda").innerHTML = `<div style="width:100%"><div class="rampa" style="background:linear-gradient(90deg,${DIV.join(",")})"></div>
      <div class="rampa-etq"><span>fuente: se queda sin bicis</span><span>lo justo</span><span>imán: se llena</span></div></div>`;
    $("#pulso-explica").innerHTML = `<p class="nota">Cada viaje mueve una bici de una estación a otra. Con todos los viajes de los días laborables armé una cadena de Markov: la probabilidad de que una bici que sale de A termine en B. Su distribución estacionaria dice dónde terminarían las bicis si nadie las moviera. Si a una estación le toca más que su capacidad, es un <b>imán</b>. Si le toca menos, es una <b>fuente</b>.</p>`;
  } else {
    $("#pulso-leyenda").innerHTML = Object.values(D.seg).map((s) => `<span><i style="background:${s.color}"></i>${esc(s.nombre)} (${s.estaciones})</span>`).join("");
    $("#pulso-explica").innerHTML = Object.values(D.seg).map((s) => `<p class="nota"><b style="color:var(--tinta)">${esc(s.nombre)}.</b> ${esc(s.descripcion)}</p>`).join("");
  }
  repintarMarcadores();
}

/* ------------------------------------------------------------------ ATINA */
function pintarAtina() {
  const v = D.desem?.vivo;
  const cont = $("#vivo-desempeno");
  if (!v) {
    cont.innerHTML = `<p class="nota">${esc(D.desem?.nota || "Todavía no hay suficientes fotos del feed para calificar en vivo.")} ` +
      `Llevo ${D.desem?.horas_de_fotos ?? 0} horas de fotos. Cada predicción se califica una hora después.</p>`;
    graficas.cal?.destroy();
  } else {
    const num = (x) => (x == null ? "–" : x.toFixed(2));
    const fila = (nombre, x, y, clase = "") =>
      `<tr class="${clase}"><td>${nombre}</td><td>${num(x.auc)}</td><td>${x.top20 != null ? pct(x.top20) : "–"}</td><td>${num(y.auc)}</td><td>${y.top20 != null ? pct(y.top20) : "–"}</td></tr>`;
    cont.innerHTML = `<div class="cifras">
        <div class="kpi"><div class="v">${num(v.vaciar.modelo.auc)}</div><div class="t">AUC para vaciarse</div></div>
        <div class="kpi"><div class="v">${pct(v.vaciar.modelo.top20)}</div><div class="t">aciertos en el top 20</div></div>
        <div class="kpi"><div class="v">${fmt(v.predicciones_calificadas)}</div><div class="t">predicciones calificadas</div></div>
      </div>
      <p class="nota">${v.horas_calificadas ?? ""} horas con fotos minuto a minuto. Cuento si la estación tocó cero en algún momento de la hora siguiente, solo en horario de servicio.
        AUC: 0.5 es adivinar, 1 es perfecto. Top 20: de las 20 que el método marcó como más riesgosas, cuántas sí se vaciaron.</p>
      <table class="tabla"><thead><tr><th></th><th>AUC vaciar</th><th>Top 20 vaciar</th><th>AUC llenar</th><th>Top 20 llenar</th></tr></thead><tbody>
        ${fila("Modelo + cadena", v.vaciar.modelo, v.llenar.modelo, "nuestro")}
        ${v.vaciar.skellam ? fila("Modelo + Skellam (antes)", v.vaciar.skellam, v.llenar.skellam, "antes") : ""}
        ${fila("Markov de estados", v.vaciar.markov, v.llenar.markov)}${fila("Regla del 20%", v.vaciar.regla_20, v.llenar.regla_20)}
      </tbody></table>
      <p class="nota">Calibración: cuando el modelo dice 40%, ¿se vacía 4 de cada 10 veces? Entre más pegada a la diagonal, mejor.</p>`;
    const linea = (cal, color, etiqueta, punteada) => ({ label: etiqueta, data: (cal || []).map((c) => ({ x: c.predicha, y: c.observada })),
      borderColor: color, backgroundColor: color, pointRadius: 4, borderWidth: 2, borderDash: punteada ? [5, 4] : [] });
    graficas.cal?.destroy();
    graficas.cal = new Chart($("#graf-calibracion"), {
      type: "line",
      data: { datasets: [
        { label: "ideal", data: [{ x: 0, y: 0 }, { x: 1, y: 1 }], borderColor: css("--rejilla"), pointRadius: 0, borderWidth: 1.5 },
        linea(v.calibracion_vaciar_skellam, css("--tenue"), "Skellam (antes)", true),
        linea(v.calibracion_vaciar, css("--tinta"), "Cadena (ahora)", false),
      ] },
      options: { ...opcionesGrafica({}), scales: {
        x: { type: "linear", min: 0, max: 1, ticks: { color: css("--tinta-2"), callback: (x) => pct(x) }, title: { display: true, text: "probabilidad que dijo el modelo", color: css("--tinta-2") }, grid: { color: css("--rejilla") }, border: { color: css("--tinta") } },
        y: { min: 0, max: 1, ticks: { color: css("--tinta-2"), callback: (x) => pct(x) }, title: { display: true, text: "lo que pasó", color: css("--tinta-2") }, grid: { color: css("--rejilla") }, border: { display: false } } } },
    });
  }

  const ph = D.desem?.prueba_historica;
  if (ph) {
    const mods = Object.keys(ph.todas_las_horas).sort((a, b) => ph.todas_las_horas[a]["1"].wape - ph.todas_las_horas[b]["1"].wape);
    graficas.modelos?.destroy();
    graficas.modelos = new Chart($("#graf-modelos"), {
      type: "bar",
      data: {
        labels: mods.map((m) => NOMBRES_MODELO[m] || m),
        datasets: [
          { label: "todas las horas", data: mods.map((m) => ph.todas_las_horas[m]["1"].wape * 100), backgroundColor: mods.map((m, i) => (i < 2 ? css("--tinta") : css("--tenue"))), barPercentage: 0.8 },
          { label: "hora pico", data: mods.map((m) => (ph.hora_pico[m]?.["1"].wape ?? 0) * 100), backgroundColor: css("--rejilla"), barPercentage: 0.8 },
        ],
      },
      options: { ...opcionesGrafica({ yTitulo: "" }), indexAxis: "y",
        plugins: { ...opcionesGrafica({}).plugins, legend: { display: true, align: "start", labels: { boxWidth: 12, boxHeight: 12, font: { size: 11, weight: 600 } } },
          piso: { x: ph.piso_azar != null ? ph.piso_azar * 100 : null, texto: "PISO DEL AZAR" } },
        scales: { x: { beginAtZero: true, ticks: { color: css("--tinta-2"), callback: (x) => `${x}%` }, grid: { color: css("--rejilla") },
          title: { display: true, text: "WAPE: error absoluto / viajes reales", color: css("--tinta-2") } },
          y: { ticks: { color: css("--tinta"), font: { weight: 700 } }, grid: { display: false } } } },
      plugins: [lineaPiso],
    });
  }
}

iniciar();
