/**
 * Servidor de la civilización de Nueva Córdoba.
 *
 * Corre la simulación (NPCs recolectando, construyendo, remodelando) de forma
 * CONTINUA en el servidor, sin depender de que nadie tenga el navegador
 * abierto. El frontend (la página con Three.js) solo consulta este servidor
 * cada pocos segundos para dibujar el estado actual — nunca simula nada por
 * su cuenta.
 *
 * Requisitos: Node.js 18+
 * Instalación: npm install
 * Uso local:   node servidor_cordoba.js
 * Deploy:      pensado para Render (Web Service), ver instrucciones aparte.
 *
 * Variables de entorno opcionales (persistencia en Supabase):
 *   SUPABASE_URL, SUPABASE_KEY  -> si están seteadas, guarda el estado ahí
 *                                  además de en el archivo local, para que
 *                                  sobreviva a un redeploy (el disco de
 *                                  Render se resetea en cada deploy).
 */

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");

const app = express();
app.use(cors()); // permite que el frontend en Netlify (otro dominio) consulte este servidor
const PUERTO = process.env.PORT || 3000;

// ===========================================================================
// CONFIGURACIÓN (mismos valores que usaba el cliente)
// ===========================================================================
const REF_LAT = -31.4255;
const REF_LON = -64.1865;
const METROS_POR_GRADO_LAT = 111320;
const METROS_POR_GRADO_LON = 111320 * Math.cos(REF_LAT * Math.PI / 180);

const TIEMPO_RECOLECCION = 2.2;
const TIEMPO_CONSTRUCCION = 7;
const CAPACIDAD_POR_CASA = 3;
const INTERVALO_NACIMIENTO = 12;
const VELOCIDAD_NPC = 9;
const ALTURA_MAX_RENOVACION = 55;
const INCREMENTO_ALTURA_RENOVACION = 2.4;

// El servidor corre más rápido que tiempo real, para que la ciudad se sienta
// viva y en movimiento constante (como pediste, "estilo GTA").
const FACTOR_VELOCIDAD = 3;
const TICK_MS = 200; // cada 200ms se actualiza el mundo

function proyectar(lat, lon) {
  return {
    x: (lon - REF_LON) * METROS_POR_GRADO_LON,
    z: -(lat - REF_LAT) * METROS_POR_GRADO_LAT,
  };
}
function centroide(puntos) {
  let x = 0, z = 0;
  for (const p of puntos) { x += p.x; z += p.z; }
  return { x: x / puntos.length, z: z / puntos.length };
}
function costoEdificio() { return { madera: 10, piedra: 6 }; }
function costoRenovacion() { return { madera: 5, piedra: 3 }; }

// ===========================================================================
// CARGA DE DATOS REALES (el mismo JSON cacheado de OpenStreetMap)
// ===========================================================================
const RUTA_DATOS_OSM = path.join(__dirname, "nueva_cordoba_datos.json");
const elementosOSM = JSON.parse(fs.readFileSync(RUTA_DATOS_OSM, "utf-8"));

const edificiosOSM = elementosOSM.filter(e => e.type === "way" && e.tags && e.tags.building && e.geometry && e.geometry.length >= 3);

const footprints = edificiosOSM.map(e => {
  const puntos = e.geometry.map(g => proyectar(g.lat, g.lon));
  const centro = centroide(puntos);
  const niveles = parseInt(e.tags["building:levels"]) || (2 + Math.floor(Math.random() * 3));
  const altura = Math.max(3, niveles * 3);
  return { footprint: puntos, centro, altura, dist: Math.hypot(centro.x, centro.z) };
}).sort((a, b) => a.dist - b.dist);

console.log(`Cargados ${footprints.length} edificios reales de Nueva Córdoba.`);

// ===========================================================================
// ESTADO DEL MUNDO (vive en memoria del servidor, corre siempre)
// ===========================================================================
const RUTA_GUARDADO = path.join(__dirname, "estado_mundo.json");

let mundo = {
  stockpile: { madera: 8, piedra: 8 },
  tiempoTotal: 0,
  npcs: [],                    // { x, z, estado, objetivoRecursoId, carga, timer }
  edificiosConstruidos: [],    // { footprint, centro, altura, renovaciones }
  colaEdificios: footprints.slice(),  // pendientes
  jobActual: null,
  recursos: [],                // { id, tipo, x, z, cantidad, ocupado }
  relojNacimiento: 0,
};

function crearRecurso(id, tipo, x, z) {
  return { id, tipo, x, z, cantidad: 5, ocupado: false };
}

function generarRecursosIniciales() {
  const centrosEdificios = footprints.map(f => f.centro);
  function lejosDeEdificios(x, z, minDist) {
    return centrosEdificios.every(c => Math.hypot(c.x - x, c.z - z) > minDist);
  }
  let intentos = 0, id = 0;
  while (mundo.recursos.length < 46 && intentos < 4000) {
    intentos++;
    const x = (Math.random() - 0.5) * 560;
    const z = (Math.random() - 0.5) * 560;
    if (Math.hypot(x, z) < 20) continue;
    if (!lejosDeEdificios(x, z, 14)) continue;
    const tipo = Math.random() < 0.6 ? "madera" : "piedra";
    mundo.recursos.push(crearRecurso(id++, tipo, x, z));
  }
}

function crearNPC() {
  const angulo = Math.random() * Math.PI * 2;
  mundo.npcs.push({
    x: Math.cos(angulo) * 4, z: Math.sin(angulo) * 4,
    estado: "buscar_recurso", objetivoRecursoId: null, carga: null, timer: 0,
  });
}

// ===========================================================================
// PERSISTENCIA: archivo local siempre + Supabase opcional (sobrevive redeploys)
// ===========================================================================
let supabase = null;
if (process.env.SUPABASE_URL && process.env.SUPABASE_KEY) {
  const { createClient } = require("@supabase/supabase-js");
  supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
  console.log("Persistencia en Supabase activada.");
}

async function guardarEstado() {
  const snapshot = JSON.stringify(mundo);
  try { fs.writeFileSync(RUTA_GUARDADO, snapshot); } catch (e) { console.warn("No se pudo guardar localmente:", e.message); }

  if (supabase) {
    try {
      await supabase.from("mundo_cordoba").upsert({ id: 1, datos: mundo, actualizado_en: new Date().toISOString() });
    } catch (e) {
      console.warn("No se pudo guardar en Supabase:", e.message);
    }
  }
}

async function cargarEstadoGuardado() {
  if (supabase) {
    try {
      const { data, error } = await supabase.from("mundo_cordoba").select("datos").eq("id", 1).single();
      if (!error && data) { console.log("Estado restaurado desde Supabase."); return data.datos; }
    } catch (e) { console.warn("No se pudo leer de Supabase:", e.message); }
  }
  if (fs.existsSync(RUTA_GUARDADO)) {
    try {
      console.log("Estado restaurado desde archivo local.");
      return JSON.parse(fs.readFileSync(RUTA_GUARDADO, "utf-8"));
    } catch (e) { console.warn("Archivo de guardado corrupto, arrancando de cero."); }
  }
  return null;
}

// ===========================================================================
// LÓGICA DE SIMULACIÓN (misma máquina de estados que tenía el cliente)
// ===========================================================================
function distancia(a, b) { return Math.hypot(a.x - b.x, a.z - b.z); }

function recursoDisponibleMasCercano(pos) {
  let mejor = null, mejorDist = Infinity;
  for (const r of mundo.recursos) {
    if (r.ocupado || r.cantidad <= 0) continue;
    const d = distancia(pos, r);
    if (d < mejorDist) { mejorDist = d; mejor = r; }
  }
  return mejor;
}

function moverHacia(npc, destino, delta) {
  const dx = destino.x - npc.x, dz = destino.z - npc.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.4) return true;
  const paso = VELOCIDAD_NPC * delta;
  npc.x += (dx / dist) * Math.min(paso, dist);
  npc.z += (dz / dist) * Math.min(paso, dist);
  return false;
}

function elegirEdificioParaRenovar() {
  if (mundo.edificiosConstruidos.length === 0) return null;
  return mundo.edificiosConstruidos.reduce((menor, e) => (e.renovaciones < menor.renovaciones ? e : menor));
}

function intentarIniciarConstruccion() {
  if (mundo.jobActual) return;

  if (mundo.colaEdificios.length > 0) {
    const costo = costoEdificio();
    if (mundo.stockpile.madera < costo.madera || mundo.stockpile.piedra < costo.piedra) return;
    mundo.stockpile.madera -= costo.madera;
    mundo.stockpile.piedra -= costo.piedra;
    const siguiente = mundo.colaEdificios.shift();
    mundo.jobActual = { tipo: "construir", ...siguiente, progreso: 0, npcIndex: null };
    return;
  }

  const registro = elegirEdificioParaRenovar();
  if (!registro) return;
  const costo = costoRenovacion();
  if (mundo.stockpile.madera < costo.madera || mundo.stockpile.piedra < costo.piedra) return;
  mundo.stockpile.madera -= costo.madera;
  mundo.stockpile.piedra -= costo.piedra;
  const nuevaAltura = Math.min(registro.altura + INCREMENTO_ALTURA_RENOVACION, ALTURA_MAX_RENOVACION);
  mundo.jobActual = { tipo: "renovar", registro, centro: registro.centro, altura: nuevaAltura, progreso: 0, npcIndex: null };
}

function finalizarEdificio(job) {
  if (job.tipo === "construir") {
    mundo.edificiosConstruidos.push({ footprint: job.footprint, centro: job.centro, altura: job.altura, renovaciones: 0 });
  } else {
    job.registro.altura = job.altura;
    job.registro.renovaciones += 1;
  }
}

function actualizarNPC(npc, indice, delta) {
  switch (npc.estado) {
    case "buscar_recurso": {
      const r = recursoDisponibleMasCercano(npc);
      if (!r) return;
      r.ocupado = true;
      npc.objetivoRecursoId = r.id;
      npc.estado = "caminar_a_recurso";
      break;
    }
    case "caminar_a_recurso": {
      const r = mundo.recursos.find(rr => rr.id === npc.objetivoRecursoId);
      if (!r || r.cantidad <= 0) { npc.estado = "buscar_recurso"; return; }
      if (moverHacia(npc, r, delta)) { npc.estado = "recolectar"; npc.timer = 0; }
      break;
    }
    case "recolectar": {
      npc.timer += delta;
      if (npc.timer >= TIEMPO_RECOLECCION) {
        const r = mundo.recursos.find(rr => rr.id === npc.objetivoRecursoId);
        if (r) {
          r.cantidad -= 1;
          r.ocupado = false;
          npc.carga = r.tipo;
          if (r.cantidad <= 0) {
            setTimeout(() => { r.cantidad = 5; }, 25000 / FACTOR_VELOCIDAD);
          }
        }
        npc.estado = "caminar_a_deposito";
      }
      break;
    }
    case "caminar_a_deposito": {
      if (moverHacia(npc, { x: 0, z: 0 }, delta)) {
        mundo.stockpile[npc.carga] += 1;
        npc.carga = null;
        npc.estado = "buscar_recurso";
      }
      break;
    }
    case "ir_a_construir": {
      if (moverHacia(npc, mundo.jobActual.centro, delta)) npc.estado = "construyendo";
      break;
    }
    case "construyendo": {
      if (!mundo.jobActual) { npc.estado = "buscar_recurso"; return; }
      mundo.jobActual.progreso += delta;
      if (mundo.jobActual.progreso >= TIEMPO_CONSTRUCCION) {
        finalizarEdificio(mundo.jobActual);
        mundo.jobActual = null;
        npc.estado = "buscar_recurso";
      }
      break;
    }
  }
}

function asignarConstructorSiHaceFalta() {
  if (!mundo.jobActual || mundo.jobActual.npcIndex !== null) return;
  const indice = mundo.npcs.findIndex(n => n.estado === "buscar_recurso" || n.estado === "caminar_a_recurso");
  if (indice === -1) return;
  const npc = mundo.npcs[indice];
  if (npc.objetivoRecursoId !== null) {
    const r = mundo.recursos.find(rr => rr.id === npc.objetivoRecursoId);
    if (r) r.ocupado = false;
  }
  npc.estado = "ir_a_construir";
  mundo.jobActual.npcIndex = indice;
}

function chequearCrecimiento(delta) {
  mundo.relojNacimiento += delta;
  if (mundo.relojNacimiento < INTERVALO_NACIMIENTO) return;
  mundo.relojNacimiento = 0;
  const capacidad = mundo.edificiosConstruidos.length * CAPACIDAD_POR_CASA + 6;
  if (mundo.npcs.length < capacidad) crearNPC();
}

// ===========================================================================
// TICK PRINCIPAL: corre solo, para siempre, mientras el proceso esté vivo
// ===========================================================================
function tick() {
  const delta = (TICK_MS / 1000) * FACTOR_VELOCIDAD;
  mundo.tiempoTotal += delta;
  mundo.npcs.forEach((npc, i) => actualizarNPC(npc, i, delta));
  intentarIniciarConstruccion();
  asignarConstructorSiHaceFalta();
  chequearCrecimiento(delta);
}

// ===========================================================================
// API HTTP
// ===========================================================================
app.get("/estado", (req, res) => {
  res.json({
    dia: Math.floor(mundo.tiempoTotal / 40),
    poblacion: mundo.npcs.length,
    stockpile: mundo.stockpile,
    edificiosConstruidosCount: mundo.edificiosConstruidos.length,
    totalEdificiosReales: footprints.length,
    alturas: mundo.edificiosConstruidos.map(e => e.altura),
    renovaciones: mundo.edificiosConstruidos.map(e => e.renovaciones),
    npcs: mundo.npcs.map(n => ({ x: n.x, z: n.z, estado: n.estado })),
  });
});

app.get("/recursos", (req, res) => {
  res.json(mundo.recursos.map(r => ({ tipo: r.tipo, x: r.x, z: r.z })));
});

app.get("/health", (req, res) => res.send("ok")); // para el ping de cron-job.org

// ===========================================================================
// ARRANQUE
// ===========================================================================
async function arrancar() {
  const guardado = await cargarEstadoGuardado();
  if (guardado) {
    mundo = guardado;
    console.log(`Mundo restaurado: ${mundo.edificiosConstruidos.length} edificios, población ${mundo.npcs.length}.`);
  } else {
    generarRecursosIniciales();
    for (let i = 0; i < 5; i++) crearNPC();
    console.log("Mundo nuevo iniciado.");
  }

  setInterval(tick, TICK_MS);           // la simulación corre para siempre
  setInterval(guardarEstado, 15000);    // guarda cada 15s por si el proceso se reinicia

  app.listen(PUERTO, () => console.log(`Servidor de Nueva Córdoba escuchando en el puerto ${PUERTO}`));
}

arrancar();
