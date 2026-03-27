const https = require("https");
const http = require("http");

exports.handler = async function (event) {
  const shipment = event.queryStringParameters?.shipment;
  if (!shipment) {
    return { statusCode: 400, body: JSON.stringify({ error: "Falta shipment" }) };
  }

  let steps = [], fechaEstimada = null, paqueteria = null;

  try {
    const url = `https://tracking.goboxful.com?shipment=${shipment}`;
    const html = await fetchUrl(url);
    
    steps = parseTracking(html);
    fechaEstimada = parseFechaEstimada(html);
    paqueteria = parsePaqueteria(html);

    // Si no encontró pasos, intentar con API interna
    if (steps.filter(s => s.done).length === 0) {
      const apiResult = await tryBoxFullAPI(shipment);
      if (apiResult && apiResult.steps && apiResult.steps.length > 0) {
        steps = apiResult.steps;
        if (apiResult.fechaEstimada) fechaEstimada = apiResult.fechaEstimada;
        if (apiResult.paqueteria) paqueteria = apiResult.paqueteria;
      }
    }
  } catch(e) {
    try {
      const apiResult = await tryBoxFullAPI(shipment);
      if (apiResult) {
        steps = apiResult.steps || [];
        fechaEstimada = apiResult.fechaEstimada;
        paqueteria = apiResult.paqueteria;
      }
    } catch(e2) {}
  }

  steps = guaranteeFiveSteps(steps);

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    body: JSON.stringify({ steps, fechaEstimada, paqueteria }),
  };
};

async function tryBoxFullAPI(shipment) {
  const endpoints = [
    `https://api.goboxful.com/shipments/${shipment}`,
    `https://api.goboxful.com/tracking/${shipment}`,
    `https://tracking.goboxful.com/api/shipment/${shipment}`,
    `https://tracking.goboxful.com/api/tracking?number=${shipment}`,
  ];
  
  for (const endpoint of endpoints) {
    try {
      const data = await fetchJson(endpoint);
      if (data) {
        return parseApiResponse(data);
      }
    } catch(e) {}
  }
  return null;
}

async function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    lib.get(url, { 
      headers: { 
        "User-Agent": "Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36",
        "Accept": "application/json",
        "X-Requested-With": "XMLHttpRequest"
      } 
    }, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try { resolve(JSON.parse(data)); } 
        catch(e) { resolve(null); }
      });
    }).on("error", () => resolve(null));
  });
}

function parseApiResponse(data) {
  const ALL_STATES = ["Creado", "Registrado", "Recolectado", "Ruta a destino", "Entregado"];
  const steps = ALL_STATES.map(s => ({ title: s, date: "Pendiente", done: false }));
  
  const events = data?.events || data?.tracking || data?.history || data?.shipment?.events || [];
  if (Array.isArray(events) && events.length > 0) {
    events.forEach(e => {
      const desc = (e.description || e.status || e.event || '').toLowerCase();
      const date = e.timestamp || e.date || e.datetime || '';
      steps.forEach(s => {
        if (desc.includes(s.title.toLowerCase().split(' ')[0])) {
          s.done = true;
          s.date = date || 'Completado';
        }
      });
    });
  }
  
  return { steps, fechaEstimada: data?.estimatedDelivery || null, paqueteria: data?.carrier || null };
}

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith("https") ? https : http;
    const req = lib.get(url, { 
      headers: { 
        "User-Agent": "Mozilla/5.0 (Linux; Android 11; Pixel 5) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "es-HN,es;q=0.9",
        "Cache-Control": "no-cache",
        "Referer": "https://www.goboxful.com/"
      },
      timeout: 8000
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        fetchUrl(res.headers.location).then(resolve).catch(reject);
        return;
      }
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => resolve(data));
    });
    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
  });
}

function parseFechaEstimada(html) {
  const patterns = [
    /[Ff]echa estimada de entrega[\s\S]{0,150}?(\d{1,2}\s+de\s+\w+[,\s]+\d{4})/i,
    /[Ff]echa estimada[\s\S]{0,150}?(\d{1,2}\s+de\s+\w+[,\s]+\d{4})/i,
    /"estimatedDelivery"\s*:\s*"([^"]+)"/i,
    /estimatedDeliveryDate[^>]*>([^<]+)</i,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m) return m[1].trim();
  }
  return null;
}

function parsePaqueteria(html) {
  const patterns = [
    />([A-Z][a-zA-Z\s]{2,20})<\/[^>]*>\s*<[^>]*>[^<]*[Ee]nvío a cargo/i,
    /"carrier"\s*:\s*"([^"]+)"/i,
    /paqueter[^<]{0,30}<\/[^>]*>\s*(?:<[^>]*>){0,3}([A-Z][a-zA-Z\s]{2,25})<\//i,
  ];
  for (const p of patterns) {
    const m = html.match(p);
    if (m && m[1].trim().length > 1) return m[1].trim();
  }
  return null;
}

function parseTracking(html) {
  const ALL_STATES = ["Creado", "Registrado", "Recolectado", "Ruta a destino", "Entregado"];
  let steps = [];

  // Buscar __NEXT_DATA__
  const nextDataMatch = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (nextDataMatch) {
    try {
      const nextData = JSON.parse(nextDataMatch[1]);
      const findEvents = (obj) => {
        if (!obj || typeof obj !== 'object') return null;
        if (Array.isArray(obj.events)) return obj.events;
        if (Array.isArray(obj.tracking)) return obj.tracking;
        for (const key of Object.keys(obj)) {
          const result = findEvents(obj[key]);
          if (result) return result;
        }
        return null;
      };
      const events = findEvents(nextData);
      if (events && events.length > 0) {
        steps = events.map(e => ({
          title: e.description || e.status || e.name || e.title || '',
          date: e.date || e.timestamp || e.createdAt || '',
          done: !!(e.completed || e.done || e.date)
        }));
      }
    } catch(e) {}
  }

  // Fallback a parseo de HTML
  if (steps.length === 0) {
    const timelineRegex = /<li[^>]*>([\s\S]*?)<\/li>/gi;
    let match;
    while ((match = timelineRegex.exec(html)) !== null) {
      const block = match[1];
      const titleMatch = block.match(/<[^>]*>([^<]*(?:Creado|Registrado|Recolectado|Ruta|Entregado)[^<]*)<\/[^>]*>/i);
      if (!titleMatch) continue;
      const dateMatch = block.match(/(\d{1,2}\s+\w+\s+\d{4}[^<]*\d{1,2}:\d{2}[^<]*)/i);
      const isPending = /[Pp]endiente/i.test(block);
      const isCompleted = /[Cc]ompletado/i.test(block) || !!dateMatch;
      steps.push({
        title: titleMatch[1].trim(),
        date: dateMatch ? dateMatch[1].trim() : (isPending ? "Pendiente" : "Completado"),
        done: isCompleted && !isPending,
      });
    }
  }

  return guaranteeFiveSteps(steps);
}

function guaranteeFiveSteps(steps) {
  const ALL_STATES = ["Creado", "Registrado", "Recolectado", "Ruta a destino", "Entregado"];
  
  steps.sort((a, b) => {
    const ai = ALL_STATES.findIndex(o => a.title.toLowerCase().includes(o.toLowerCase().split(' ')[0]));
    const bi = ALL_STATES.findIndex(o => b.title.toLowerCase().includes(o.toLowerCase().split(' ')[0]));
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });

  let lastDoneIndex = -1;
  steps.forEach((s, i) => { if (s.done) lastDoneIndex = i; });
  steps.forEach((s, i) => {
    if (i <= lastDoneIndex) {
      s.done = true;
      if (s.date === 'Pendiente' || !s.date) s.date = 'Completado';
    }
  });

  const foundKeys = steps.map(s => s.title.toLowerCase());
  ALL_STATES.forEach(name => {
    const key = name.toLowerCase().split(' ')[0];
    if (!foundKeys.some(t => t.includes(key))) {
      steps.push({ title: name, date: "Pendiente", done: false });
    }
  });

  steps.sort((a, b) => {
    const ai = ALL_STATES.findIndex(o => a.title.toLowerCase().includes(o.toLowerCase().split(' ')[0]));
    const bi = ALL_STATES.findIndex(o => b.title.toLowerCase().includes(o.toLowerCase().split(' ')[0]));
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });

  return steps;
}