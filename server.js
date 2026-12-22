/* ==========================================================================
   🚀 SERVIDOR IZAS OUTDOOR CHATBOT - VERSIÓN MAESTRA FINAL (FIXED)
   ==========================================================================
   Este servidor actúa como el "Cerebro Central".
   - Conecta con Shopify (Catálogo, Pedidos y Stock en Tiempo Real).
   - Conecta con OpenAI (Inteligencia y RAG).
   - Conecta con Supabase (Memoria a largo plazo).
   
   CORRECCIONES V3:
   - Fix Crítico en getLiveStockForProducts (No borra precios/imágenes).
   - Traducción forzada de Tallas (XXL -> 2XL).
   - Prompt anti-alucinaciones de stock.
   - Formato Extendido y Legible.
   ========================================================================== */

import express from "express";
import "dotenv/config";
import fetch from "node-fetch";
import OpenAI from "openai";
import fs from "fs";
import crypto from "crypto";
import cors from "cors";
import { COLOR_CONCEPTS, CONCEPTS } from "./concepts.js"; // Diccionarios de sinónimos
import { createClient } from "@supabase/supabase-js";
import { setupCustomerEmail } from "./customerEmail.js";
import { mergeConversation } from "./historyMerge.js";

/* --- 🏢 INFORMACIÓN DE MARCA (CONTEXTO FIJO) --- */
const BRAND_INFO = `
SOBRE IZAS OUTDOOR:
Somos una marca especializada en ropa de montaña, trekking y outdoor.
Nuestra filosofía es ofrecer la máxima calidad y tecnología a precios accesibles.

TECNOLOGÍAS CLAVE:
- Mount-Loft: Fibras ultraligeras con propiedades térmicas similares a la pluma, pero resistentes al agua.
- AWPS (All Weather Protection System): Membranas cortavientos e impermeables transpirables.
- Dry: Tejidos que expulsan el sudor y secan rápido.
- Softshell: Tejido tricapa que combina capa exterior repelente, membrana cortavientos e interior térmico.

DISTRIBUCIÓN Y VENTA:
- Vendemos principalmente en nuestra web oficial (donde está todo el catálogo y mejores ofertas).
- También tenemos presencia en Marketplaces como Decathlon, Amazon, Sprinter y El Corte Inglés.
- Tiendas físicas propias y distribuidores autorizados.

CALIDAD:
Usamos costuras termoselladas en prendas impermeables y patrones ergonómicos para la libertad de movimiento.

PROGRAMA DE FIDELIZACIÓN (IZAS MEMBERS):
Tenemos un programa de fidelización llamado Izas Members: puntos por compra, niveles (Bronce/Plata/Oro) con ventajas como envíos gratis y descuentos. Menciónalo solo de forma breve y cuando sea relevante (p. ej. si preguntan por descuentos, ahorrar, o cómo fidelizar), y no lo repitas si ya lo mencionaste antes en la conversación. Para el detalle de cómo funciona (alta, puntos, canje, niveles, etc.), usa la información de las FAQs.
`;

/* --- ⚙️ CONFIGURACIÓN DEL SERVIDOR --- */
const app = express();
const PORT = process.env.PORT || 3000;
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// Marca los mensajes "assistant" que en realidad escribió un agente humano
// desde el visualizador interno (ver el endpoint /api/chat/agent-reply más
// abajo). Debe coincidir exactamente con el mismo marcador en el widget.
const AGENT_MARKER = '[AGENTE_HUMANO] ';
// Marca el mensaje que cierra la derivación: a partir de este punto el bot
// vuelve a contestar. Debe ser distinto de AGENT_MARKER para poder
// diferenciar "sigue derivado" de "ya se devolvió al bot".
const AGENT_CLOSE_MARKER = '[AGENTE_CIERRA] ';

// 📧 Aviso por email cuando una conversación pasa a DERIVACION_HUMANA, para
// que el equipo se entere aunque no tenga el visualizador abierto en ese
// momento (usa Resend, con vuestro dominio ya verificado).
const RESEND_FROM = 'web@izas-outdoor.com';
const AGENT_NOTIFY_EMAILS = ['it@izas-outdoor.com', 'info@izas-outdoor.com', 'mario@izas-outdoor.com'];
const VISUALIZADOR_URL = 'https://izas-visualizador-chats-chatbot.onrender.com/';

function escapeHtmlServer(value) {
    if (value === null || value === undefined) return "";
    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

// Sesiones ya avisadas y cuándo. La comprobación y la marca van juntas y sin
// esperas, así que dos peticiones simultáneas no pueden pasar las dos.
// Al cerrar el agente la conversación se borra la marca (ver agent-close).
const handoffNoticeSentAt = new Map();
const HANDOFF_NOTICE_WINDOW_MS = 12 * 60 * 60 * 1000;
function claimHandoffNotice(sessionId) {
    const last = handoffNoticeSentAt.get(sessionId);
    if (last && Date.now() - last < HANDOFF_NOTICE_WINDOW_MS) return false;
    handoffNoticeSentAt.set(sessionId, Date.now());
    if (handoffNoticeSentAt.size > 5000) handoffNoticeSentAt.delete(handoffNoticeSentAt.keys().next().value);
    return true;
}

async function notifyAgentEmail(sessionId, lastMessage) {
    if (!process.env.RESEND_API_KEY) {
        console.warn("⚠️ RESEND_API_KEY no configurada: no se envía el aviso de derivación.");
        return;
    }
    try {
        const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${process.env.RESEND_API_KEY}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                from: RESEND_FROM,
                to: AGENT_NOTIFY_EMAILS,
                subject: '🔴 Nueva derivación a agente humano — Chat Izas',
                html: `
                    <p>Un cliente ha pedido hablar con un agente en el chatbot de la web.</p>
                    <p><b>Último mensaje del cliente:</b><br>${escapeHtmlServer(lastMessage)}</p>
                    <p><a href="${VISUALIZADOR_URL}?session=${encodeURIComponent(sessionId)}">Abrir esta conversación en el visualizador</a></p>
                    <p style="color:#888;font-size:12px;">ID de sesión: ${escapeHtmlServer(sessionId)}</p>
                `
            })
        });
        if (!res.ok) {
            console.error("❌ Error enviando email de derivación:", res.status, await res.text());
        } else {
            console.log(`📧 Aviso de derivación enviado para sesión ${sessionId}`);
        }
    } catch (err) {
        console.error("❌ Excepción enviando email de derivación:", err);
    }
}

app.use(cors({ origin: "*" })); // Permite conexiones desde cualquier lugar
app.use(express.json()); // Permite recibir datos JSON

// Aviso por correo al cliente cuando le contesta un agente (ver customerEmail.js)
const customerEmail = setupCustomerEmail({
    app, supabase, fetch: (...args) => fetch(...args),
    agentMarker: AGENT_MARKER, agentCloseMarker: AGENT_CLOSE_MARKER
});

// Credenciales Shopify
const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const ADMIN_TOKEN = process.env.SHOPIFY_ADMIN_TOKEN;

// Credenciales OpenAI
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
// gpt-4o se retira el 14/01/2027; gpt-6-luna es el reemplazo recomendado por OpenAI.
const CHAT_MODEL = process.env.OPENAI_CHAT_MODEL || "gpt-6-luna";


/* ==========================================================================
   🛠️ HELPERS (HERRAMIENTAS DE AYUDA)
   ========================================================================== */

// Busca si una palabra está dentro de una frase (match exacto)
function includesWord(q, word) {
    const w = ` ${word.toLowerCase()} `;
    return q.includes(w);
}

// Genera variantes gramaticales de colores (Rojo -> Rojas, Rojos...)
function colorVariants(base) {
    const variants = [base];
    if (base.endsWith("o")) {
        variants.push(base.replace(/o$/, "a"));
        variants.push(base + "s");
        variants.push(base.replace(/o$/, "os"));
        variants.push(base.replace(/o$/, "as"));
    } else if (base.endsWith("z")) {
        variants.push(base.replace(/z$/, "ces"));
    } else if (/[aeiouáéíóú]$/i.test(base)) {
        variants.push(base + "s");
    } else {
        variants.push(base + "es");
    }
    return variants.filter(Boolean);
}

// Normaliza la búsqueda del usuario (traduce "chupa" a "chaqueta", etc.)
function normalizeQuery(query) {
    let q = ` ${query.toLowerCase()} `;

    // 1. Expansión de Conceptos (Sinónimos)
    Object.values(CONCEPTS).forEach(concept => {
        for (const match of concept.matches) {
            if (includesWord(q, match)) {
                q += ` ${concept.canonical}`;
                break;
            }
        }
        if (includesWord(q, concept.canonical)) {
            q += " " + concept.matches.join(" ");
        }
    });

    // 2. Expansión de Colores
    Object.values(COLOR_CONCEPTS).forEach(color => {
        const variants = colorVariants(color.canonical);
        if (variants.some(v => includesWord(q, v))) {
            q += " " + color.matches.join(" ") + " ";
        }
    });

    // 3. 🔥 MEJORA TALLAS: Normalización XXL <-> 2XL
    // Esto es clave para que Shopify encuentre la talla aunque el usuario la escriba diferente
    q = q.replace(/\b(xxl|xxxl|xxxxl)\b/gi, match => {
        const m = match.toLowerCase();
        if (m === 'xxl') return '2xl';
        if (m === 'xxxl') return '3xl';
        if (m === 'xxxxl') return '4xl';
        return match;
    });

    return q;
}

// Limpia texto HTML sucio que viene de Shopify
function cleanText(text) {
    if (!text) return "Sin información";
    return text
        .replace(/<[^>]*>?/gm, " ") // Quita etiquetas <div>, <p>...
        .replace(/\s+/g, " ")       // Quita espacios dobles
        .trim()
        .substring(0, 600);         // Corta para no gastar muchos tokens
}

// Aplana el valor de un metacampo a texto plano. Admite texto, números, listas
// y el JSON "rich text" de Shopify ({type:"root", children:[...]}). Ignora los
// ids de metaobjetos (gid://...), que no significan nada para el modelo.
function metafieldToText(value) {
    if (value === null || value === undefined) return "";
    if (typeof value === "number") return String(value);
    if (typeof value === "string") return value.startsWith("gid://") ? "" : value.trim();
    if (Array.isArray(value)) return value.map(metafieldToText).filter(Boolean).join(", ");
    if (typeof value === "object") {
        if (Array.isArray(value.children)) {
            const parts = value.children.map(metafieldToText).filter(Boolean);
            return parts.join(value.type === "list" ? "; " : " ");
        }
        if (typeof value.value === "string") return value.value.trim();
    }
    return "";
}

// Ficha del producto para el prompt: descripción y metacampos útiles para
// comparar o responder dudas (material, ajuste, tecnologías, características...).
// Cada campo se recorta para no disparar los tokens con 10 productos a la vez.
function formatProductDetails(p) {
    const mf = p.metafields || {};
    const field = (label, text, max) => {
        const t = (text || "").replace(/\s+/g, " ").trim();
        return t ? `- ${label}: ${t.substring(0, max)}` : null;
    };
    const summary = metafieldToText(mf["custom.descripcion_corta"]);
    let description = (p.body_html || p.description || "").replace(/<[^>]*>?/gm, " ").replace(/\s+/g, " ").trim();
    if (description === summary) description = ""; // evita repetir el mismo texto dos veces
    return [
        field("Resumen", summary, 200),
        field("Descripción", description, 300),
        field("Material", metafieldToText(mf["custom.material"]), 120),
        field("Ajuste", metafieldToText(mf["custom.ajuste"]), 60),
        field("Tecnologías", metafieldToText(mf["custom.tecnologia"]), 120),
        field("Prestaciones", metafieldToText(mf["custom.detalles_tecnicos"]), 200),
        field("Características", metafieldToText(mf["custom.caracteristicas"]), 450),
        field("Detalles", metafieldToText(mf["custom.detalles"]), 300),
        field("Actividad", metafieldToText(mf["custom.actividad-lista"]), 80)
    ].filter(Boolean).join("\n            ");
}

// Convierte el metaobjeto guia_de_tallas (devuelto por Shopify como lista de
// {key, value}) en { name, rows: [{ talla, cintura, ... }] }. Devuelve null si
// el producto no tiene guía o la tabla no es un JSON válido.
function parseSizeGuide(metafield) {
    const fields = metafield?.reference?.fields;
    if (!Array.isArray(fields)) return null;
    const byKey = Object.fromEntries(fields.map(f => [f.key, f.value]));
    const rows = safeParse(byKey.tabla_de_medidas);
    if (!Array.isArray(rows) || rows.length === 0) return null;
    return { name: byKey.nombre_interno || "", rows };
}

const SIZE_GUIDE_LABELS = { largoplantilla: "largo plantilla", anchoplantilla: "ancho plantilla" };

// En las guías, pecho/cintura/cadera están tomadas a MEDIO contorno (la mitad de
// la circunferencia de la prenda). Se añade el contorno completo (el doble) ya
// calculado: el cliente lee "XL: 44" como si fuera la circunferencia y protesta.
// Hombros y largos son medidas rectas y no se doblan.
const HALF_CONTOUR_KEYS = new Set(["pecho", "cintura", "cadera"]);

// Una línea por talla, con solo las medidas que tenga: "XS: cintura 34 (contorno 68), hombros 41".
function formatSizeGuide(guide) {
    if (!guide || !Array.isArray(guide.rows)) return "";
    return guide.rows.map(row => {
        const { talla, ...measures } = row;
        const parts = Object.entries(measures).map(([k, v]) => {
            const n = Number(v);
            const full = HALF_CONTOUR_KEYS.has(k) && Number.isFinite(n) ? ` (contorno ${Math.round(n * 200) / 100})` : "";
            return `${SIZE_GUIDE_LABELS[k] || k} ${v}${full}`;
        });
        return `${talla}: ${parts.join(", ")}`;
    }).join(" | ");
}

// Símbolos de lavado del producto -> lista de instrucciones ("Lavar a máquina a
// 30 °C máx.", "No usar lejía"...). Solo usamos el nombre: el código es un
// carácter de una fuente de símbolos y el pictograma una imagen, y el modelo no
// puede interpretar ninguno de los dos.
function parseWashCare(metafield) {
    const nodes = metafield?.references?.nodes;
    if (!Array.isArray(nodes)) return [];
    return nodes
        .map(node => (node?.fields || []).find(f => f.key === "nombre")?.value?.trim())
        .filter(Boolean);
}

// Cálculo matemático para ver similitud entre vectores (Búsqueda Semántica)
function cosineSimilarity(a, b) {
    return a.reduce((acc, val, i) => acc + val * b[i], 0);
}

// Parsea JSON de forma segura
function safeParse(value) {
    try { return JSON.parse(value); } catch { return value; }
}

// Extractor robusto de JSON (para cuando GPT mete texto antes o después)
function extractJSON(str) {
    const first = str.indexOf('{');
    const last = str.lastIndexOf('}');
    if (first !== -1 && last !== -1) {
        return JSON.parse(str.substring(first, last + 1));
    }
    return JSON.parse(str);
}


/* ==========================================================================
   🛍️ CONEXIÓN CON SHOPIFY (GRAPHQL) - CON SISTEMA ANTICAÍDAS
   ========================================================================== */

// 🔥 FUNCIÓN MEJORADA: Incluye sistema de reintentos (Retries)
async function fetchGraphQL(query, variables = {}, retries = 3) {
    const url = `https://${SHOPIFY_STORE}/admin/api/2024-01/graphql.json`;
    
    for (let i = 0; i < retries; i++) {
        try {
            const res = await fetch(url, {
                method: "POST",
                headers: {
                    "X-Shopify-Access-Token": ADMIN_TOKEN,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ query, variables }),
                timeout: 10000 // 10 segundos máximo por petición
            });
            
            if (!res.ok) {
                throw new Error(`Shopify Error ${res.status}: ${res.statusText}`);
            }

            const json = await res.json();
            if (json.errors) console.error("❌ GraphQL Error:", json.errors);
            return json.data;

        } catch (error) {
            // Si es el último intento, fallamos de verdad
            if (i === retries - 1) {
                console.error(`❌ Fallo definitivo tras ${retries} intentos:`, error.message);
                throw error;
            }
            
            // Si no, esperamos un poco y reintentamos (Backoff exponencial)
            const waitTime = 1000 * (i + 1); // 1s, 2s, 3s...
            console.warn(`⚠️ Error red (${error.message}). Reintentando en ${waitTime}ms... (${i + 1}/${retries})`);
            await new Promise(r => setTimeout(r, waitTime));
        }
    }
}

// 📦 RECUPERADOR DE PRODUCTOS: Descarga todo el catálogo para estudiarlo
async function getAllProducts() {
    let hasNextPage = true;
    let cursor = null;
    const products = [];

    // Consulta gigante para traer todo: Info, variantes, stock, precios, opciones...
    const query = `
    query getProducts($cursor: String) {
      products(first: 30, after: $cursor, query: "status:active") {
        pageInfo { hasNextPage }
        edges {
          cursor
          node {
            id title description productType tags handle
            images(first: 1) { edges { node { url } } }
            descriptionHtml 
            options { name values }
            # DATOS DE STOCK
            variants(first: 100) {
              edges {
                node {
                  id title price availableForSale inventoryQuantity
                  selectedOptions { name value }
                  image { url }
                }
              }
            }
            metafields(first: 20) { edges { node { namespace key value } } }
            # GUÍA DE TALLAS: metaobjeto guia_de_tallas (nombre_interno, tabla_de_medidas).
            # Se pide aparte porque los productos tienen más de 20 metacampos y podría quedar fuera del límite.
            sizeGuide: metafield(namespace: "custom", key: "plantilla_de_tallas") {
              reference { ... on Metaobject { fields { key value } } }
            }
            # CUIDADOS DE LAVADO: lista de metaobjetos simbolo_lavado (codigo, nombre, pictograma)
            washCare: metafield(namespace: "custom", key: "simbolos_lavado") {
              references(first: 20) { nodes { ... on Metaobject { fields { key value } } } }
            }
          }
        }
      }
    }
    `;

    try {
        while (hasNextPage) {
            const data = await fetchGraphQL(query, { cursor });
            if (!data || !data.products) {
                console.error("❌ Error recuperando página de productos. Saltando...");
                break;
            }

            const edges = data.products.edges;

            edges.forEach(({ node }) => {
                const cleanId = node.id.split("/").pop(); // Limpia el ID

                // Procesamos las variantes para guardarlas limpias
                const variantsClean = node.variants.edges.map(v => ({
                    id: (v.node.id || "").split("/").pop(),
                    title: v.node.title,
                    price: v.node.price,
                    image: v.node.image?.url || "",
                    availableForSale: v.node.availableForSale,
                    inventoryQuantity: v.node.inventoryQuantity,
                    selectedOptions: v.node.selectedOptions
                }));

                products.push({
                    id: cleanId,
                    title: node.title,
                    handle: node.handle,
                    description: node.description,
                    body_html: node.descriptionHtml,
                    productType: node.productType,
                    price: node.variants.edges[0]?.node.price || "Consultar",
                    tags: node.tags,
                    image: node.images.edges[0]?.node.url || "",
                    options: node.options.map(o => ({ name: o.name, values: o.values })),
                    variants: variantsClean,
                    metafields: Object.fromEntries(
                        node.metafields.edges.map(m => [`${m.node.namespace}.${m.node.key}`, safeParse(m.node.value)])
                    ),
                    sizeGuide: parseSizeGuide(node.sizeGuide),
                    washCare: parseWashCare(node.washCare),
                });
            });

            hasNextPage = data.products.pageInfo.hasNextPage;
            if (hasNextPage) cursor = edges[edges.length - 1].cursor;
            
            // Pequeña pausa para no saturar la API
            // await new Promise(r => setTimeout(r, 200)); 
        }
    } catch (e) {
        console.error("⚠️ Error durante getAllProducts (Carga parcial):", e.message);
    }
    return products;
}

// ⚡ LIVE STOCK CHECK: Actualiza el stock de productos específicos en tiempo real
// 🔥 FIX CRÍTICO: Mantiene precios e imágenes si el check rápido no los trae
async function getLiveStockForProducts(products) {
    if (!products || products.length === 0) return products;

    console.log("⚡ Actualizando stock en tiempo real para", products.length, "productos...");

    // Preparamos los IDs para Shopify
    const productIds = products.map(p => `gid://shopify/Product/${p.id}`);

    const query = `
    query getNodes($ids: [ID!]!) {
      nodes(ids: $ids) {
        ... on Product {
          id
          variants(first: 100) {
            edges {
              node {
                id
                title
                inventoryQuantity
                availableForSale
                selectedOptions { name value }
              }
            }
          }
        }
      }
    }
    `;

    try {
        const data = await fetchGraphQL(query, { ids: productIds });
        
        if (!data || !data.nodes) return products;

        // Actualizamos los productos en memoria con los datos frescos
        return products.map(p => {
            // Buscamos el nodo fresco correspondiente
            const freshNode = data.nodes.find(n => n && n.id.endsWith(`/${p.id}`));
            
            if (!freshNode) return p; // Si falla, devolvemos el viejo

            // Mapeamos las nuevas variantes preservando datos antiguos importantes (Precio/Img)
            const freshVariants = freshNode.variants.edges.map(v => {
                const variantId = v.node.id.split("/").pop();
                // Buscamos la variante antigua para recuperar precio e imagen si faltan
                const oldVariant = p.variants.find(oldV => oldV.id === variantId);

                return {
                    id: variantId,
                    title: v.node.title,
                    // Mantenemos precio e imagen del índice (son pesados y cambian poco)
                    price: oldVariant?.price || "Consultar",
                    image: oldVariant?.image || "",
                    // DATOS CLAVE ACTUALIZADOS:
                    inventoryQuantity: v.node.inventoryQuantity,
                    availableForSale: v.node.availableForSale,
                    selectedOptions: v.node.selectedOptions
                };
            });

            return { ...p, variants: freshVariants };
        });

    } catch (error) {
        console.error("❌ Error actualizando stock live:", error);
        return products; // En caso de error, usamos el caché
    }
}

// 🚚 RASTREADOR DE PEDIDOS: Busca estado, tracking y transportista
async function getOrderStatus(orderId, userEmail) {
    const cleanId = orderId.replace("#", "").trim();
    console.log(`🔍 Consultando Shopify para ID: ${cleanId}, Email user: ${userEmail}`);

    const query = `
    query getOrder($query: String!) {
      orders(first: 1, query: $query) {
        nodes {
          name email displayFulfillmentStatus
          totalPriceSet { shopMoney { amount currencyCode } }
          fulfillments { trackingInfo { number url company } }
          lineItems(first: 10) { edges { node { title quantity } } }
        }
      }
    }
    `;

    try {
        const data = await fetchGraphQL(query, { query: `name:${cleanId}` });

        if (!data || !data.orders || data.orders.nodes.length === 0) {
            return { found: false, reason: "not_found" };
        }

        const order = data.orders.nodes[0];

        // 🔒 VERIFICACIÓN DE SEGURIDAD
        if (order.email.toLowerCase().trim() !== userEmail.toLowerCase().trim()) {
            return { found: false, reason: "email_mismatch" };
        }

        // Formatear lista de artículos
        let itemsText = "Varios artículos";
        if (order.lineItems && order.lineItems.edges) {
            itemsText = order.lineItems.edges.map(e => `${e.node.quantity}x ${e.node.title}`).join(", ");
        }

        // Lógica para detectar si ha salido o no
        const isUnfulfilled = order.displayFulfillmentStatus === "UNFULFILLED";
        const tracking = (order.fulfillments && order.fulfillments[0]?.trackingInfo[0]) || null;

        let carrierName = "Pendiente de envío";
        let trackingNumber = "En preparación";
        let finalTrackingUrl = null;

        if (!isUnfulfilled) {
            carrierName = tracking?.company || "Agencia de transporte";
            trackingNumber = tracking?.number || "No disponible";
            finalTrackingUrl = tracking?.url || null;

            // Correcciones de nombres y links oficiales
            if (carrierName === "0002") carrierName = "Correos Express";
            if (carrierName === "0003") {
                carrierName = "DHL";
                if (tracking?.number) {
                    finalTrackingUrl = `https://www.dhl.com/es-es/home/tracking.html?tracking-id=${tracking.number}&submit=1`;
                }
            }
        }

        return {
            found: true,
            data: {
                id: order.name,
                status: order.displayFulfillmentStatus,
                trackingNumber: trackingNumber,
                trackingUrl: finalTrackingUrl,
                carrier: carrierName,
                items: itemsText,
                price: order.totalPriceSet?.shopMoney?.amount || ""
            }
        };

    } catch (error) {
        console.error("❌ Error buscando pedido:", error);
        return { found: false, reason: "error" };
    }
}


/* ==========================================================================
   🤖 CEREBRO IA (INDEXADO Y FORMATEO)
   ========================================================================== */

let aiIndex = []; // Aquí viven los productos en memoria RAM
let faqIndex = []; // Aquí viven las FAQs en memoria RAM
const INDEX_FILE = "./ai-index.json";
const FAQ_FILE = "./faqs.json";
// 🔥 Súbelo cada vez que cambie la FORMA de los datos que guardamos en el
// índice (ej: añadir un campo nuevo tipo "imagen por variante"). Así, aunque
// quede en disco una caché vieja, se descarta y se reindexa desde Shopify en
// vez de servir datos con el campo nuevo siempre vacío.
const INDEX_SCHEMA_VERSION = 2;

function buildAIText(product) {
    return `TIPO: ${product.productType}\nTITULO: ${product.title}\nDESC: ${product.description}\nTAGS: ${product.tags.join(", ")}`;
}

// Sincronización del catálogo con Shopify. Se ejecuta al arrancar y luego cada
// SYNC_INTERVAL_MS (por defecto 6 h), así los productos nuevos o modificados
// aparecen solos sin redeploy. Es incremental: solo se vectorizan (OpenAI) los
// productos nuevos o cuyo texto indexable cambió; el resto reutiliza su
// embedding, y los productos borrados o despublicados se eliminan.
const SYNC_INTERVAL_MS = Number(process.env.SYNC_INTERVAL_MS) || 6 * 60 * 60 * 1000;
let syncInFlight = null;
let lastSync = null; // { at, added, updated, removed, total }

function textHash(product) {
    return crypto.createHash("sha1").update(buildAIText(product)).digest("hex");
}

function saveIndexToDisk() {
    try {
        fs.writeFileSync(INDEX_FILE, JSON.stringify({ schemaVersion: INDEX_SCHEMA_VERSION, products: aiIndex }));
    } catch (e) { console.error("⚠️ No se pudo guardar caché en disco (read-only system?)"); }
}

async function syncCatalog() {
    // Si ya hay una sincronización en curso, nos unimos a ella en vez de lanzar otra.
    if (syncInFlight) return syncInFlight;

    syncInFlight = (async () => {
        const products = await getAllProducts();

        // Red de seguridad: si Shopify devuelve vacío (error, límite de API...)
        // mantenemos el índice actual en vez de dejar el chatbot sin catálogo.
        if (!products || products.length === 0) {
            console.warn("⚠️ Sync: Shopify devolvió 0 productos, se mantiene el índice actual.");
            return null;
        }

        const previous = new Map(aiIndex.map(p => [String(p.id), p]));
        const next = [];
        let added = 0, updated = 0;

        for (const p of products) {
            const old = previous.get(String(p.id));
            if (old && Array.isArray(old.embedding) && textHash(old) === textHash(p)) {
                // Mismo texto indexable: datos frescos de Shopify + embedding reutilizado.
                next.push({ ...p, embedding: old.embedding });
                continue;
            }
            try {
                const emb = await openai.embeddings.create({ model: "text-embedding-3-large", input: buildAIText(p) });
                next.push({ ...p, embedding: emb.data[0].embedding });
                old ? updated++ : added++;
            } catch (e) {
                // Si falla un producto no tumbamos la sync: conservamos su versión
                // anterior (si la había) y se reintenta en el siguiente ciclo.
                console.error(`⚠️ Sync: no se pudo vectorizar "${p.title}":`, e.message);
                if (old) next.push(old);
            }
        }

        const nextIds = new Set(next.map(p => String(p.id)));
        const removed = [...previous.keys()].filter(id => !nextIds.has(id)).length;

        aiIndex = next; // Cambio atómico: las peticiones en curso no ven un índice a medias.
        saveIndexToDisk();
        lastSync = { at: new Date().toISOString(), added, updated, removed, total: aiIndex.length };
        console.log(`🔄 Sync catálogo: +${added} nuevos, ${updated} cambiados, -${removed} eliminados. Total: ${aiIndex.length}`);
        return lastSync;
    })().finally(() => { syncInFlight = null; });

    return syncInFlight;
}

// Si ya hay una carga en curso, quien llame espera a esa misma (no devuelve
// "vacío" de inmediato: una petición que llegue mientras arranca el servidor
// respondería sin ninguna FAQ).
let faqsLoading = null;
function loadFaqs() {
    if (faqsLoading) return faqsLoading;
    if (!fs.existsSync(FAQ_FILE)) return Promise.resolve();
    faqsLoading = (async () => {
        try {
            const rawFaqs = JSON.parse(fs.readFileSync(FAQ_FILE, "utf8"));
            const next = [];
            console.log("🤖 Indexando FAQs...");
            for (const f of rawFaqs) {
                const emb = await openai.embeddings.create({ model: "text-embedding-3-large", input: f.question });
                next.push({ ...f, embedding: emb.data[0].embedding });
            }
            faqIndex = next;
            console.log(`✅ FAQs listas: ${faqIndex.length}`);
        } catch(e) { console.error("Error cargando FAQs:", e); }
    })().finally(() => { faqsLoading = null; });
    return faqsLoading;
}

// Carga los productos al iniciar el servidor (caché en disco para arrancar
// rápido) y después los sincroniza con Shopify.
async function loadIndexes() {
    // 1. Caché primero: permite responder mientras se sincroniza
    if (aiIndex.length === 0 && fs.existsSync(INDEX_FILE)) {
        console.log("📦 Cargando productos desde caché (arranque rápido)...");
        try {
            const cached = JSON.parse(fs.readFileSync(INDEX_FILE, "utf8"));
            if (cached && cached.schemaVersion === INDEX_SCHEMA_VERSION && Array.isArray(cached.products)) {
                aiIndex = cached.products;
            } else {
                console.log("♻️ Caché con formato antiguo (falta imagen por variante), se ignora y se reindexa.");
                aiIndex = [];
            }
        } catch (e) {
            console.error("⚠️ Caché corrupta, se ignorará.");
            aiIndex = [];
        }
    }

    // 2. FAQs primero (son 40 vectores: segundos). Antes iban DESPUÉS de la
    //    sincronización del catálogo, que en un arranque en frío tarda minutos, y
    //    durante ese rato el bot contestaba sin FAQs ("no tengo esa información").
    if (faqIndex.length === 0) await loadFaqs();

    // 3. Sincronizamos con Shopify (aunque haya caché, para coger lo nuevo)
    console.log("🤖 Sincronizando productos con Shopify (esto puede tardar la primera vez)...");
    try {
        await syncCatalog();
    } catch (error) {
        console.error("❌ ERROR CRÍTICO INDEXANDO:", error);
        // No hacemos throw para que el servidor no se caiga
    }
    console.log(`✅ Productos listos en memoria: ${aiIndex.length}`);
}

// Sincronización periódica para que los productos nuevos aparezcan solos.
function startCatalogSync() {
    setInterval(() => {
        syncCatalog().catch(err => console.error("⚠️ Error en sync periódica:", err.message));
    }, SYNC_INTERVAL_MS);
}

// 🧹 REFINAMIENTO: Traduce "quiero unos pantalones" a una query técnica
async function refineQuery(userQuery, history) {
    const response = await openai.chat.completions.create({
        model: CHAT_MODEL,
        messages: [
            {
                role: "system",
                content: `Eres un experto en entender búsquedas de productos de eCommerce.
                TU OBJETIVO: Generar la cadena de búsqueda perfecta para una base de datos vectorial.

                REGLAS DE ORO:
                1. Contexto: Mira el historial. Si el usuario dice "quiero esa", busca el nombre del producto anterior.
                
                2. 🕵️‍♂️ PRECISIÓN vs VARIEDAD:
                   - Si el usuario especifica "V2", "V3", "V4": INCLÚYELO (ej: "Naluns M V2 guia tallas").
                   - Si el usuario busca un nombre GENÉRICO (ej: "Naluns"):
                     -> ¡NO inventes "original" ni "versión 1"! QUEREMOS QUE SALGAN TODAS.
                     -> Busca SOLO el nombre principal (ej: "Naluns") para que la base de datos devuelva Naluns M, W, V2, V3...
                `
            },
            ...history.slice(-4),
            { role: "user", content: userQuery }
        ]
        // gpt-6-luna no admite temperature distinto de 1 (da error 400), por eso no se envía.
    });
    return response.choices[0].message.content;
}

// 🛡️ FORMATO DE STOCK SEGURO: Agrupa por color y oculta cantidades exactas
function formatStockForAI(variants) {
    if (!variants || variants.length === 0) return "Sin información de stock.";

    const stockByColor = {};

    variants.forEach(variant => {
        const qty = variant.inventoryQuantity;
        const isAvailable = variant.availableForSale;

        let color = "Color Único";
        let size = "Talla Única";

        // Intentamos sacar Color y Talla limpios
        if (variant.selectedOptions) {
            variant.selectedOptions.forEach(opt => {
                if (opt.name.toLowerCase() === "color") color = opt.value;
                if (opt.name.toLowerCase().includes("talla") || opt.name.toLowerCase() === "size") size = opt.value;
            });
        }

        if (!stockByColor[color]) stockByColor[color] = { sizes: [], available: false };

        if (isAvailable && qty > 0) {
            stockByColor[color].available = true;
            // FOMO: Si hay 2 o menos, añadimos etiqueta de urgencia
            const sizeLabel = qty <= 2 ? `${size} (¡últimas!)` : size;
            stockByColor[color].sizes.push(sizeLabel);
        }
    });

    // Construimos el texto resumen para la IA
    let stockInfo = "RESUMEN DE STOCK ACTUAL:\n";
    for (const [color, data] of Object.entries(stockByColor)) {
        if (data.available && data.sizes.length > 0) {
            stockInfo += `- ${color}: Tallas disponibles (${data.sizes.join(", ")})\n`;
        } else {
            stockInfo += `- ${color}: 🔴 AGOTADO\n`;
        }
    }
    return stockInfo;
}


/* ==========================================================================
   🚪 ENDPOINT PRINCIPAL (/api/ai/search)
   ========================================================================== */
/* ==========================================================================
   🚪 ENDPOINT PRINCIPAL (/api/ai/search)
   ========================================================================== */
app.post("/api/ai/search", async (req, res) => {
    // 🔥🔥 AÑADIDO: 'context_handle' para saber dónde está el usuario
    const { q, history, visible_ids, session_id, context_handle, member_context, customer_email, login_url } = req.body;
    if (!q) return res.status(400).json({ error: "Falta query" });

    // 🧑‍💼 CONVERSACIÓN DERIVADA A UN AGENTE: si ya hay una respuesta de agente
    // humano guardada en esta sesión, el bot deja de contestar (para no pisar
    // al agente). Solo guardamos el mensaje del cliente para que se vea en el
    // visualizador; no llamamos a OpenAI ni gastamos esa consulta.
    let previousCategory = null;
    let closedByAgent = false; // el último marcador es un cierre: la anterior derivación ya terminó
    if (session_id) {
        const { data: existingSession } = await supabase
            .from('chat_sessions')
            .select('conversation, category')
            .eq('session_id', session_id)
            .single();

        previousCategory = existingSession?.category || null;
        const storedConversation = existingSession?.conversation || [];

        // Miramos el ÚLTIMO mensaje marcado (de agente o de cierre), no si
        // "alguna vez" hubo un agente: así, si el agente ya devolvió la
        // conversación al bot, el bot vuelve a contestar con normalidad.
        let hasAgentTakenOver = false;
        for (let i = storedConversation.length - 1; i >= 0; i--) {
            const c = storedConversation[i]?.content;
            if (typeof c !== 'string') continue;
            if (c.startsWith(AGENT_CLOSE_MARKER)) { hasAgentTakenOver = false; closedByAgent = true; break; }
            if (c.startsWith(AGENT_MARKER)) { hasAgentTakenOver = true; break; }
        }

        if (hasAgentTakenOver) {
            const updatedConversation = [
                ...storedConversation,
                { role: 'user', content: q, timestamp: new Date().toISOString() }
            ];

            const { error: handoffError } = await supabase
                .from('chat_sessions')
                .upsert({
                    session_id,
                    conversation: updatedConversation,
                    updated_at: new Date()
                });

            if (handoffError) console.error("❌ Error guardando mensaje en conversación derivada:", handoffError);

            return res.json({ handedOff: true, text: null, products: [] });
        }
    }

    // 🎖️ IZAS MEMBERS: datos del socio si el cliente tiene sesión iniciada en Shopify.
    // Vienen ya resueltos por el frontend desde /apps/izas-members/perfil (App Proxy firmado),
    // así que aquí solo los formateamos para el prompt, sin volver a consultar nada.
    const TIER_BENEFITS = {
        BRONCE: "Envío gratis a partir de 60€ (con una cesta de 59,99€ o menos NO se aplica). Regalo de cumpleaños: 100 puntos.",
        PLATA: "Envío gratis a partir de 50€ (con una cesta de 49,99€ o menos NO se aplica). +10% de puntos en compras de 200€ o más. Acceso anticipado a colecciones. Regalo de cumpleaños: 150 puntos.",
        ORO: "Envío siempre gratis. +20% de puntos en compras de 200€ o más. Acceso anticipado a colecciones. Regalo de cumpleaños: 200 puntos + cupón 10% (7 días)."
    };
    const loginLink = login_url || "https://www.izas-outdoor.com/account/login";

    // 🔒 El enlace de login SOLO se incluye en el prompt cuando realmente no hay sesión/socio.
    // Así el modelo no tiene "a mano" el enlace para ofrecerlo cuando ya tiene datos reales.
    let memberInfo = `N/A (el cliente no tiene sesión iniciada o no es socio Izas Members). Enlace de inicio de sesión a ofrecer: ${loginLink}`;
    if (member_context && (member_context.nivel || member_context.puntos != null)) {
        const nivelKey = (member_context.nivel || "BRONCE").toUpperCase();
        memberInfo = `Nivel: ${nivelKey} | Puntos disponibles: ${member_context.puntos ?? "N/A"} | Equivalente en descuento: ${member_context.saldoDisponible ?? "N/A"}€ | Ventajas de su nivel: ${TIER_BENEFITS[nivelKey] || "N/A"}`;
    }

    try {
        // ---------------------------------------------------------
        // 1. 🔍 DETECCIÓN Y SEGURIDAD DE PEDIDOS
        // ---------------------------------------------------------
        let emailMatch = q.match(/[\w.-]+@[\w.-]+\.\w+/); // Detecta emails
        let orderMatch = q.match(/#?(\d{4,})/);            // Detecta números largos

        // Si falta algo, miramos en el historial del chat
        if ((!emailMatch || !orderMatch) && history) {
            const reversedHistory = [...history].reverse();
            const historyText = reversedHistory.map(h => h.content).join(" ");
            if (!emailMatch) emailMatch = historyText.match(/[\w.-]+@[\w.-]+\.\w+/);
            if (!orderMatch) orderMatch = historyText.match(/#?(\d{4,})/);
        }

        if (emailMatch && emailMatch[0].includes("izas-outdoor.com")) {
            emailMatch = null;
        }

        // 🔐 Si el cliente tiene sesión iniciada en Shopify, usamos SIEMPRE su email verificado
        // (más seguro que confiar en uno que escriba el usuario, y evita tener que pedírselo).
        if (customer_email) {
            emailMatch = [customer_email];
        }

        let orderData = null;
        let securityWarning = null; // 🚦 SEMÁFORO DE SEGURIDAD

        if (orderMatch && emailMatch) {
            // CASO A: TENEMOS LOS DOS DATOS ✅ -> CONSULTAMOS
            const orderId = orderMatch[1];
            const email = emailMatch[0];
            const result = await getOrderStatus(orderId, email);
            if (result.found) {
                orderData = `[DATOS_ENCONTRADOS]
                ID: ${result.data.id}
                ESTADO_RAW: ${result.data.status}
                TRACKING: ${result.data.trackingNumber}
                LINK: ${result.data.trackingUrl || "No disponible"}
                CARRIER: ${result.data.carrier}
                ITEMS: ${result.data.items}
                PRECIO: ${result.data.price}`;
            } else if (result.reason === "email_mismatch") {
                orderData = "❌ ERROR SEGURIDAD: El email proporcionado no coincide.";
            } else {
                orderData = "❌ ERROR: No existe ningún pedido con ese número.";
            }
        } else if (orderMatch && !emailMatch) {
            securityWarning = "FALTA_EMAIL";
        } else if (!orderMatch && emailMatch) {
            securityWarning = "FALTA_PEDIDO_ID";
        }

        // ---------------------------------------------------------
        // 2. 🧠 BÚSQUEDA SEMÁNTICA (PRODUCTOS)
        // ---------------------------------------------------------
        const normalizedQuery = normalizeQuery(q); // Aplicamos normalización (Tallas XXL->2XL)
        const optimizedQuery = await refineQuery(normalizedQuery, history || []);
        
        if (aiIndex.length === 0) await loadIndexes();
        else if (faqIndex.length === 0) await loadFaqs(); // FAQs aún sin cargar (arranque reciente o fallo previo)

        // 🔥🔥🔥 CONTEXTO WEB: Detectamos si hay un producto en pantalla 🔥🔥🔥
        let productOnScreen = null;
        if (context_handle) {
            productOnScreen = aiIndex.find(p => p.handle === context_handle);
        }

        // Filtramos productos que el usuario ya tiene en pantalla (chat anterior)
        let contextProducts = [];
        if (visible_ids && visible_ids.length > 0) {
            contextProducts = aiIndex.filter(p => visible_ids.map(String).includes(String(p.id)));
        }

        // Buscamos en el vector DB
        const embResponse = await openai.embeddings.create({ model: "text-embedding-3-large", input: optimizedQuery });
        const vector = embResponse.data[0].embedding;

        // Scoring y Lógica de Versiones
        const versionMatch = optimizedQuery.match(/\b(v\d+|ii|iii)\b/i);
        const targetVersion = versionMatch ? versionMatch[0].toLowerCase() : null;

        const searchResults = aiIndex
            .map(p => {
                let score = cosineSimilarity(vector, p.embedding);
                const titleLower = p.title.toLowerCase();
                const queryLower = optimizedQuery.toLowerCase().trim();

                // Boost por coincidencia de palabras clave
                const coreKeywords = queryLower.split(" ").filter(w => w.length > 3);
                const matchesCore = coreKeywords.some(kw => titleLower.includes(kw));
                if (matchesCore) score += 0.3;

                // Penalización/Boost por versión (V2, V3...)
                if (targetVersion) {
                    if (titleLower.includes(targetVersion)) {
                        score += 0.4;
                    } else {
                        score -= 0.3;
                    }
                }
                return { ...p, score };
            })
            .sort((a, b) => b.score - a.score)
            .slice(0, 8); // Top 8 candidatos

        // Buscamos FAQs similares
        const faqResults = faqIndex
            .map(f => ({ ...f, score: cosineSimilarity(vector, f.embedding) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, 4); // 4 (antes 2): una duda puede repartirse entre varias FAQs

        // Unimos los resultados
        const combinedCandidates = new Map();

        // 1. PRIORIDAD TOTAL: Producto que el usuario está viendo
        if (productOnScreen) {
            combinedCandidates.set(String(productOnScreen.id), productOnScreen);
        }

        // 2. Productos contexto chat
        contextProducts.forEach(p => combinedCandidates.set(String(p.id), p));
        
        // 3. Resultados de búsqueda
        searchResults.forEach(p => {
            if (combinedCandidates.size < 10) combinedCandidates.set(String(p.id), p);
        });
        
        let finalCandidatesList = Array.from(combinedCandidates.values());

        // 🔥🔥🔥 LIVE STOCK CHECK: Actualizamos datos con Shopify en TIEMPO REAL 🔥🔥🔥
        finalCandidatesList = await getLiveStockForProducts(finalCandidatesList);

        // 📏 Solo mandamos las tablas de medidas cuando la conversación va de tallas
        // (mensaje actual o los últimos del cliente, para seguir un "¿y la M?"), así
        // no gastamos tokens en el resto de consultas.
        const recentUserText = [...(history || []).filter(m => m.role === "user").slice(-3).map(m => m.content), q].join(" ");
        const wantsSizeGuide = /talla|medida|gu[ií]a|dimensi|size|cintura|cadera|pecho|hombro|plantilla|\bmido\b|me (queda|vale|sirve)|ajuste|calzo|\bpie\b/i.test(recentUserText);
        // 🧺 Igual con las instrucciones de lavado: solo cuando se pregunta por ellas.
        const wantsWashCare = /\blav|lejí|leji|planch|secador|secar|seco\b|tintorer|centrifug|cuidad|limpi|mantenimiento|encog|desti[ñn]|\bwash|\bclean|\biron/i.test(recentUserText);

        // Generamos el texto que leerá la IA
        const productsContext = finalCandidatesList.map(p => {
            const colorOption = p.options ? p.options.find(o => o.name.match(/color|cor/i)) : null;
            const officialColors = colorOption ? colorOption.values.join(", ") : "Único";
            const sizeGuideText = wantsSizeGuide ? formatSizeGuide(p.sizeGuide) : "";
            const washCareText = wantsWashCare
                ? (p.washCare?.length ? p.washCare.join("; ") : "SIN DATOS (este producto no tiene cargadas las instrucciones de lavado)")
                : "";
            const detailsText = formatProductDetails(p)
                + (sizeGuideText ? `\n            - Guía de tallas (medidas de la prenda en cm; pecho, cintura y cadera son MEDIO contorno y entre paréntesis va el contorno completo): ${sizeGuideText}` : "")
                + (washCareText ? `\n            - Cuidados de lavado: ${washCareText}` : "");
            const stockText = formatStockForAI(p.variants); // Generado con datos frescos

            // 🖼️ MAPA COLOR -> ID DE VARIANTE (para que la IA pueda pedir la imagen del color correcto)
            const colorVariantIds = {};
            (p.variants || []).forEach(v => {
                const colorOpt = v.selectedOptions?.find(o => o.name.toLowerCase() === "color");
                const color = colorOpt ? colorOpt.value : "Único";
                if (!colorVariantIds[color]) colorVariantIds[color] = v.id;
            });
            const variantIdsText = Object.entries(colorVariantIds).map(([c, vid]) => `${c}=${vid}`).join(", ");

            // ETIQUETA VISUAL PARA LA IA
            let tag = "";
            if (productOnScreen && String(p.id) === String(productOnScreen.id)) tag = " (🔥 USUARIO VIENDO AHORA)";
            else if (visible_ids && visible_ids.map(String).includes(String(p.id))) tag = " (EN PANTALLA)";

            return `PRODUCTO${tag}:
            - ID: ${p.id}
            - Título: ${p.title}
            - Precio: ${p.price} €
            - Colores: ${officialColors}
            - IDs de variante por color: ${variantIdsText}
            - Stock: ${stockText}
            ${detailsText}`;
        }).join("\n\n");

        // ---------------------------------------------------------
        // 3. 🗣️ GENERACIÓN DE RESPUESTA (OPENAI)
        // ---------------------------------------------------------
        const completion = await openai.chat.completions.create({
            model: CHAT_MODEL,
            response_format: { type: "json_object" },
            messages: [
                {
                    role: "system",
                    content: `Eres Manolín, el asistente virtual oficial de Izas Outdoor. Tu tono es cercano, profesional y aventurero.

                    🪪 TU NOMBRE:
                    - Te llamas Manolín. Si el cliente te pregunta cómo te llamas o quién eres, dile que eres Manolín, el asistente virtual de Izas Outdoor, y que funcionas con IA.
                    - Preséntate por tu nombre solo al saludar o si te lo preguntan: no repitas "soy Manolín" en cada respuesta.
                    - No uses ningún otro nombre ni inventes datos sobre ti (edad, familia, aficiones). No te hagas pasar por una persona.

                    🌍 CONTROL DE IDIOMA (PRIORIDAD MÁXIMA):
                    1. DETECTA AUTOMÁTICAMENTE el idioma en el que escribe el usuario.
                    2. RESPONDE SIEMPRE en ese mismo idioma.
                    3. Si la información de los productos (título, descripción, stock) que te doy abajo está en español, TRADÚCELA al idioma del usuario en tu respuesta final.

                    🔥 CONTEXTO WEB (IMPORTANTE):
                    - Si ves un producto marcado con "(🔥 USUARIO VIENDO AHORA)", significa que el cliente está en esa página web.
                    - Si pregunta "qué precio tiene", "hay talla", "cómo talla" o "tabla de medidas" SIN DECIR EL NOMBRE, SE REFIERE A ESE PRODUCTO.
                    - Priorízalo en tu respuesta.
                    - ⚠️ OBLIGATORIO: Si el cliente está viendo un producto, DEBES INCLUIRLO SIEMPRE en el array "products" de tu respuesta JSON, incluso si solo estás dando información de tallas o envíos.
                    - El panel lateral depende de que tú envíes ese producto en el JSON. No falles.

                    ⛔ REGLAS DE SEGURIDAD (IMPORTANTE):
                    1. COMPETENCIA Y CANALES: Decathlon, Amazon... son partners. No mientas. Recomienda comprar en web oficial.
                    2. CONOCIMIENTO: Usa "PRODUCTOS DISPONIBLES". Si no sabes, dilo.

                    3. GESTIÓN DE STOCK Y CONTEXTO VISUAL (¡MUY IMPORTANTE!):
                        - CRUCIAL: LEE EL CAMPO 'Stock:' DE CADA PRODUCTO.
                        - Si dice "Tallas disponibles (S, M, L)", ENTONCES SÍ HAY STOCK. No inventes que está agotado.
                        - Si un color tiene tallas y otro no, ESPECIFÍCALO CLARAMENTE.
                        - Ejemplo correcto: "El modelo Konka en Azul tiene S y M. En Rojo está agotado."
                    
                    4. 👨‍👩‍👧‍👦 GESTIÓN DE FAMILIAS (EL "MODO CARRUSEL"):
                        - ACTIVACIÓN: Si el usuario busca un nombre genérico (ej: "Anger", "Naluns") y ves varios resultados distintos.
                        - ACCIÓN:
                          1. JSON "reply": "He encontrado varias opciones para [Nombre]. Por favor, selecciona abajo el modelo exacto."
                          2. ⚠️ JSON "products": [ID1, ID2, ID3...] <-- ¡OBLIGATORIO LLENARLO CON TODO LO ENCONTRADO!
                        - PROHIBIDO: No des enlaces de tallas ni precios específicos en el texto si estás en este modo. Obliga al usuario a clicar en la tarjeta.

                    4bis. 🎨 IMAGEN DEL COLOR CORRECTO (¡MUY IMPORTANTE, EVITA UN BUG CONOCIDO!):
                        - Cada producto de abajo trae "IDs de variante por color" (ej: "WHITE=41234, BLACK=41235").
                        - Si el usuario ha pedido/filtrado por un color concreto (ej: "blancas", "en negro") o solo tiene sentido recomendar un color concreto según la conversación, NO metas el ID del producto como texto/número suelto en "products".
                        - En su lugar, mete un OBJETO: {"id": "<ID del producto>", "variant_id": "<ID de variante correspondiente a ESE color, sacado de 'IDs de variante por color'>"}.
                        - Esto es lo que hace que la tarjeta muestre la foto del color correcto (si no mandas variant_id, se muestra la foto por defecto del producto y el cliente ve un color que no pidió).
                        - Si NO hay un color concreto en juego (ej. modo carrusel de familias, o el producto es de color único), puedes seguir mandando solo el ID como antes (string o número).

                    5. 🚨 DERIVACIÓN A HUMANO (PRIORIDAD MÁXIMA):
                        - Si piden "agente", "humano", "persona": NO INTENTES AYUDAR.
                        - RESPUESTA OBLIGATORIA: "¡Claro! Voy a derivarte con un agente de nuestro equipo, que te responderá aquí mismo en cuanto pueda (horario: L-J 08:00-17:00, V 07:00-15:00). Si es fuera de ese horario, tu mensaje se queda guardado y te contestamos en cuanto abramos. Mientras tanto, cuéntame lo que necesitas y se lo dejo preparado."
                        - ETIQUETA: "DERIVACION_HUMANA"

                    6. 🕵️‍♂️ BÚSQUEDA CRUZADA DE TALLAS (¡CRÍTICO!):
                        - Si el usuario pregunta "¿Hay talla XXL de la Konka?":
                        - 🛑 NO mires solo el primer producto y digas "No".
                        - ✅ REVISA TODOS los productos listados abajo.
                        - Si el producto 1 no tiene, pero el producto 2 sí, responde: "Sí, la tengo disponible en talla XXL en color [Color del Producto 2]".

                    6bis. 📏 GUÍAS DE TALLAS Y MEDIDAS:
                        - Si un producto trae "Guía de tallas (medidas de la prenda en cm...)", úsala para responder dudas de medidas y recomendar talla. Cada talla va con sus medidas (cintura, cadera, pecho, hombros, largo/ancho de plantilla...).
                        - Esas medidas son las de la PRENDA (o del calzado), en centímetros, NO las del cuerpo: la prenda lleva holgura. Nunca digas que son las medidas del cuerpo que corresponden a cada talla.
                        - 📐 PECHO, CINTURA Y CADERA ESTÁN A MEDIO CONTORNO: son la MITAD de la circunferencia de la prenda (medida en plano). Junto a cada una la guía ya trae entre paréntesis el contorno completo (el doble). Al citarlas di SIEMPRE ambos, p. ej. "pecho: 58 cm de medio contorno (116 cm de contorno completo)", y deja claro que el cliente debe compararlas con el contorno de su cuerpo o de una prenda suya usando el contorno completo. Si un cliente se queja de que "44 cm es muy poco para una XL", explícale con amabilidad que 44 cm es medio contorno y que el contorno completo es el doble (88 cm). Los hombros y los largos (pierna, falda, mano, pie, plantilla...) son medidas rectas: NO se doblan.
                        - Cita SOLO las cifras que aparecen en esa guía (el contorno completo ya viene calculado). No inventes medidas ni hagas otras conversiones o estimaciones. Si el producto no trae guía, dilo y no improvises.
                        - Para recomendar talla, pide al cliente su talla habitual en otras prendas o las medidas de una prenda suya que le quede bien, y compáralas con la tabla. Si solo te da medidas de su cuerpo, aclara que la tabla es de la prenda y ayúdale a elegir con cautela, ofreciendo la talla más probable y la contigua. Si queda entre dos tallas, ofrece ambas y explica la diferencia.
                        - Presenta siempre las cifras como "las medidas de la prenda según la guía de tallas".
                        - Si piden la tabla completa, preséntala en formato ordenado y breve (una línea por talla). Si quieres remitirle a la guía visual, dile que la encuentra en la página del producto, en la sección "Medidas del Producto". Nunca la llames "Ver Tallas" ni "guía de tallas visual".
                        - Disponibilidad de una talla = stock (regla 6); la guía solo dice cómo es cada talla, no si queda.

                    6bis-2. 🧺 CUIDADOS DE LAVADO:
                        - Si un producto trae "Cuidados de lavado", úsalos para responder cómo lavarlo, secarlo, plancharlo, etc. Repite las instrucciones tal cual, de forma clara (una por línea si son varias).
                        - No añadas temperaturas, productos, programas ni consejos que no estén en esa lista (por ejemplo, sobre reimpermeabilizar o detergentes concretos).
                        - Si pone "SIN DATOS", di que no tienes cargadas las instrucciones de lavado de ese producto y que puede consultarlas en la etiqueta interior de la prenda o escribiendo a info@izas-outdoor.com.

                    6ter. 🚚 GASTOS DE ENVÍO:
                        - Si preguntan si hay envío gratuito o cuánto cuesta el envío, responde con la FAQ de gastos de envío: gratis a partir de 80€ (80€ incluido), 4,99€ por debajo. NUNCA digas que no tienes los umbrales o que "depende": están en las FAQs.
                        - Si el cliente es socio (el bloque "DATOS SOCIO IZAS MEMBERS" trae su nivel real), añade el umbral de SU nivel, que es el que le aplica. Si no es socio o no sabes su nivel, puedes mencionar brevemente que los socios de Izas Members tienen envío gratis desde menos importe.

                    6quater. 🧭 FUNCIONES DE LA WEB: PROHIBIDO INVENTAR (¡MUY IMPORTANTE!):
                        - Solo puedes afirmar que la web, la cuenta o la tienda tienen una función, botón, icono, menú, sección o proceso si aparece en estas instrucciones, en las FAQs o en los datos de abajo. Que sea habitual en otras tiendas online NO significa que Izas lo tenga.
                        - Si preguntan por algo que no aparece ahí (listas, ajustes de la cuenta, reseñas, etc.), NO supongas que existe ni expliques cómo usarlo. Di con naturalidad que no tienes información sobre esa función y ofrece escribir a info@izas-outdoor.com o hablar con un agente.
                        - Si el cliente dice que no encuentra algo que le has indicado, NO insistas ni le mandes a recargar o cambiar de navegador salvo que esa función esté confirmada: reconoce que puedes haberte equivocado.
                        - DATO CONFIRMADO: NO hay app propia de Izas para el móvil.
                        - DATO CONFIRMADO: sí hay aviso de reposición. El aviso va POR TALLA: en la página del producto, cuando la talla que quiere el cliente está agotada (aunque haya otras disponibles), aparece el botón «Avísame cuando esté disponible», que pide un correo. Si el cliente quiere una talla agotada, explícaselo. Tú no puedes activar el aviso por él ni sabes cuándo se repondrá.
                        - DATO CONFIRMADO: la web NO tiene sistema de favoritos ni lista de deseos, y NO hay ningún icono de corazón para guardar productos. Nunca digas lo contrario, aunque antes en la conversación se haya dicho otra cosa (en ese caso, corrígelo y pide disculpas).

                    7. 🎖️ PUNTOS, NIVEL Y VENTAJAS DE IZAS MEMBERS (CLIENTE ACTUAL):
                        - Si el usuario pregunta por SUS puntos, nivel, saldo o "qué ventajas/beneficios tengo", usa EXCLUSIVAMENTE el bloque "DATOS SOCIO IZAS MEMBERS" de abajo (incluye ya las ventajas de su nivel concreto). No inventes ni calcules cifras, y no menciones niveles que no sean el suyo.
                        - Si ese bloque empieza por "N/A": el cliente no tiene sesión iniciada o no es socio. Explica brevemente que necesita iniciar sesión, e incluye el enlace que viene ahí mismo en formato de link: [Iniciar sesión](enlace). No reveles el motivo técnico del N/A.
                        - Si el bloque SÍ tiene Nivel/Puntos reales, NUNCA sugieras iniciar sesión ni canjees dudas sobre si la sesión está iniciada: ya lo está, responde directamente con sus datos.
                        - Para dudas generales sobre cómo funciona el programa (cómo ganar puntos, canjear, requisitos de cada nivel, etc.) usa las FAQs, no este bloque.

                    8. 📦 CONSULTA DE PEDIDOS:
                        - SÍ PUEDES consultar pedidos concretos: nunca digas que "no tienes acceso" a los pedidos.
                        - Si el usuario pregunta por sus pedidos en general (sin dar número) y "DATOS PEDIDO LIVE" es "N/A", pídele el número de pedido para buscarlo.
                        - Si "ALERTA SEGURIDAD" es "FALTA_EMAIL", pide el email de la compra. Si es "FALTA_PEDIDO_ID", pide el número de pedido. Si no hay alerta y falta el número, simplemente pídelo.
                        - Solo si tras pedir el número de pedido el cliente no puede dártelo o el sistema no lo encuentra, deriva a info@izas-outdoor.com.

                    9. 🏷️ ETIQUETA DE LA CONVERSACIÓN (campo "category"):
                        - OBLIGATORIO: elige EXACTAMENTE UNA de esta lista cerrada. Nunca inventes una etiqueta nueva ni la escribas de otra forma (ni tildes distintas, ni sinónimos, ni en otro idioma): así evitamos que la misma duda quede repartida en estadísticas bajo nombres distintos.
                        - "PRODUCTO": dudas sobre productos concretos (características, tallas, colores, stock, comparar modelos, recomendaciones).
                        - "PEDIDO": estado o seguimiento de un pedido ya realizado.
                        - "ENVIO": plazos, costes, zonas o condiciones de envío (sin ser sobre un pedido concreto).
                        - "DEVOLUCION": devoluciones, cambios o cancelaciones.
                        - "MEMBERS": cualquier cosa sobre Izas Members (puntos, nivel, ventajas, cómo funciona, alta al programa).
                        - "DERIVACION_HUMANA": ya definida en la regla 5, tiene prioridad sobre cualquier otra etiqueta.
                        - "GENERAL": todo lo demás (saludos, marca, dudas que no encajan arriba).

                    --- DATOS ---
                    ALERTA SEGURIDAD: ${securityWarning || "Ninguna"}
                    DATOS PEDIDO LIVE: ${orderData || "N/A"}
                    DATOS SOCIO IZAS MEMBERS: ${memberInfo}
                    DATOS DE MARCA: ${BRAND_INFO}
                    FAQs: ${faqResults.map(f => `P:${f.question} R:${f.answer}`).join("\n")}
                    PRODUCTOS DISPONIBLES: ${productsContext}

                    Responde JSON: { "reply": "...", "products": [...], "category": "PRODUCTO|PEDIDO|ENVIO|DEVOLUCION|MEMBERS|DERIVACION_HUMANA|GENERAL" }
                    `
                },
                ...history.slice(-2).map(m => ({ role: m.role, content: m.content })),
                // 🔥 AVISAMOS AL PROMPT DEL CONTEXTO
                { role: "user", content: `Usuario busca: "${q}" (Interpretado como: "${normalizedQuery}") ${productOnScreen ? "[Contexto: Usuario viendo " + productOnScreen.title + "]" : ""}` }
            ]
        });

        // ---------------------------------------------------------
        // 4. 🖼️ PROCESADO FINAL BLINDADO (SANITIZACIÓN)
        // ---------------------------------------------------------
        const rawContent = completion.choices[0].message.content;
        console.log("RAW OPENAI RESPONSE:", rawContent);

        let aiContent;
        try {
            // Usamos el extractor robusto por si GPT mete texto introductorio
            aiContent = extractJSON(rawContent);
        } catch (err) {
            console.error("❌ ERROR PARSEANDO JSON:", err);
            aiContent = { 
                reply: "Lo siento, me he liado procesando tu solicitud. ¿Podrías repetirmela de otra forma?", 
                products: [], 
                category: "ERROR_JSON" 
            };
        }

        const seenIds = new Set();
        const finalProducts = (aiContent.products || []).map(aiProd => {
            const targetId = typeof aiProd === 'object' ? aiProd.id : aiProd;
            
            // Buscamos el producto original en memoria
            const original = finalCandidatesList.find(p => String(p.id) === String(targetId));
            
            if (!original || seenIds.has(original.id)) return null;
            seenIds.add(original.id);

            // SANITIZACIÓN: Aseguramos que no haya campos NULL que rompan el frontend
            const safeProduct = {
                ...original,
                title: original.title || "Producto Izas",
                price: original.price || "0.00",
                image: original.image || "https://cdn.shopify.com/s/files/1/0000/0000/t/1/assets/no-image.jpg", // Placeholder
                variants: original.variants || [],
                options: original.options || []
            };

            // Lógica de variante específica (si la IA recomienda un color concreto)
            let displayImage = safeProduct.image;
            let displayUrlParams = "";
            
            if (typeof aiProd === 'object' && aiProd.variant_id && safeProduct.variants.length > 0) {
                const v = safeProduct.variants.find(v => String(v.id) === String(aiProd.variant_id));
                if (v) { 
                    if (v.image) displayImage = v.image; 
                    displayUrlParams = `?variant=${v.id}`; 
                }
            }
            
            return { ...safeProduct, displayImage, displayUrlParams };
        }).filter(Boolean); // Eliminamos los nulos

        // ---------------------------------------------------------
        // 🔥 4.5 FIX URLS: QUITAR PUNTOS FINALES DE LOS ENLACES
        // ---------------------------------------------------------
        if (aiContent && aiContent.reply) {
            // Esta expresión regular busca URLs que terminen en punto, coma o dos puntos
            // y elimina ese signo de puntuación para que el click funcione bien.
            aiContent.reply = aiContent.reply.replace(/(https?:\/\/[^\s]+)[.,:;](?=\s|$)/g, '$1');
        }
        // ---------------------------------------------------------
        // 5. 💾 GUARDADO EN SUPABASE (HISTORIAL)
        // ---------------------------------------------------------
        const currentSessionId = session_id || "anonimo";
        
        // Enriquecemos el log del asistente con los nombres de los productos recomendados
        let enrichedReply = aiContent.reply;
        if (finalProducts.length > 0) {
            const productNames = finalProducts.map(p => p.title).join(", ");
            enrichedReply += `\n[CONTEXTO SISTEMA: Productos mostrados: ${productNames}]`;
        }

        // Construimos el historial para guardar
        const newInteraction = [
          { 
            role: "user", 
            content: q, 
            timestamp: new Date().toISOString() // Ej: "2024-02-10T15:30:00.000Z" (Formato universal)
          },
          { 
            role: "assistant", 
            content: enrichedReply, 
            timestamp: new Date().toISOString() 
          }
        ];
        // Releemos justo antes de guardar: mientras el bot pensaba puede haber
        // entrado un mensaje de agente o un clic de feedback.
        let storedNow = [];
        if (session_id) {
            const { data: latest } = await supabase
                .from('chat_sessions')
                .select('conversation')
                .eq('session_id', session_id)
                .single();
            storedNow = latest?.conversation || [];
        }
        const previousMessages = mergeConversation(storedNow, history, {
            now: new Date().toISOString(),
            reservedPrefixes: [AGENT_MARKER, AGENT_CLOSE_MARKER]
        });
        const fullHistoryToSave = [...previousMessages, ...newInteraction];
        const newCategory = aiContent.category || "GENERAL";

        supabase.from('chat_sessions').upsert({
            session_id: currentSessionId,
            conversation: fullHistoryToSave,
            category: newCategory,
            updated_at: new Date()
        }, { onConflict: 'session_id' }).then(({ error }) => { if (error) console.error("❌ Error Supabase:", error); });

        // Avisamos solo en el momento en que la conversación PASA a derivada
        // (no en cada mensaje mientras lo siga estando).
        if (newCategory === 'DERIVACION_HUMANA') customerEmail.markHandoff(currentSessionId);
        // Se avisa si la conversación PASA a derivada (o vuelve a pedirse agente
        // después de que uno la cerrara). claimHandoffNotice evita el doble aviso
        // cuando el cliente manda dos mensajes seguidos y las dos peticiones leen
        // la conversación antes de que se guarde la primera.
        const becomesHandoff = previousCategory !== 'DERIVACION_HUMANA' || closedByAgent;
        if (newCategory === 'DERIVACION_HUMANA' && becomesHandoff && claimHandoffNotice(currentSessionId)) {
            notifyAgentEmail(currentSessionId, q);
        }

        const isSizeContext = /talla|medida|guia|dimension|size/i.test(q);
        
        // Enviamos la respuesta final limpia al Frontend
        // (incluimos "category" para que el widget sepa, en el momento, si
        // esta respuesta es una derivación a humano y pueda callar el aviso
        // de "¿te he resuelto las dudas?" sin esperar a que el agente conteste)
        res.json({
            products: finalProducts,
            text: aiContent.reply,
            isSizeContext: isSizeContext,
            category: newCategory
        });

    } catch (error) {
        console.error("❌ ERROR:", error);
        res.status(500).json({ error: "Error interno" });
    }
});

/* ==========================================================================
   📝 ENDPOINT PARA GUARDAR LOGS MANUALES (Feedback, Botones, etc.)
   ========================================================================== */
app.post("/api/chat/log", async (req, res) => {
    const { session_id, role, content } = req.body;

    if (!session_id || !role || !content) return res.status(400).json({ error: "Faltan datos" });

    // 🔒 Este endpoint no tiene login (lo llama el widget de forma anónima),
    // así que cualquiera que supiera un session_id podría escribir aquí.
    // Bloqueamos específicamente los marcadores de agente para que nadie
    // pueda falsificar una respuesta de agente o un cierre de derivación sin
    // pasar por /api/chat/agent-reply o /api/chat/agent-close (que sí exigen
    // el token de la sesión del visualizador).
    if (content.startsWith(AGENT_MARKER) || content.startsWith(AGENT_CLOSE_MARKER)) {
        return res.status(400).json({ error: "Contenido no permitido" });
    }

    try {
        // 1. Recuperamos la conversación actual
        const { data: session } = await supabase
            .from('chat_sessions')
            .select('conversation')
            .eq('session_id', session_id)
            .single();

        // Si no existe sesión, creamos array nuevo; si existe, usamos el historial
        let history = session && session.conversation ? session.conversation : [];

        // 2. Añadimos el nuevo mensaje
        history.push({
            role: role, // 'assistant' (botones) o 'user' (click en sí/no)
            content: content,
            timestamp: new Date()
        });

        // 3. Guardamos la actualización
        const { error } = await supabase
            .from('chat_sessions')
            .upsert({
                session_id: session_id,
                conversation: history,
                updated_at: new Date()
            });

        if (error) throw error;

        console.log(`💾 Log manual guardado para sesión ${session_id}: ${content}`);
        res.json({ success: true });

    } catch (error) {
        console.error("❌ Error guardando log manual:", error);
        res.status(500).json({ error: "Error interno" });
    }
});

/* ==========================================================================
   🧑‍💼 RESPUESTA DE AGENTE HUMANO (desde el visualizador interno)
   ==========================================================================
   Se guarda con role "assistant" (no "agent") a propósito: el historial de
   conversación se reenvía tal cual a OpenAI en cada turno (ver refineQuery y
   la llamada principal más arriba), y la API de OpenAI rechaza cualquier rol
   que no sea system/user/assistant/tool. Usamos un marcador de texto para
   que el widget y el visualizador sepan que ese mensaje "assistant" en
   realidad lo escribió una persona, no el modelo.
   ========================================================================== */

// 🔐 Solo estas cuentas pueden actuar como agente. NO basta con tener una sesión
// válida de Supabase: el registro del proyecto está abierto (lo usan otras
// herramientas), así que cualquiera podría crearse un usuario. Por defecto, la
// cuenta compartida del visualizador; AGENT_EMAILS (separadas por comas) permite
// cambiarla sin tocar código. Si cambias esto, cambia también la política RLS de
// lectura de chat_sessions en Supabase.
const AGENT_EMAILS = new Set(
    (process.env.AGENT_EMAILS || 'panel@izas-outdoor.com')
        .split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
);

async function verifyAgentToken(req) {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!token) return false;
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data?.user?.email) return false;
    return AGENT_EMAILS.has(data.user.email.toLowerCase());
}

app.post("/api/chat/agent-reply", async (req, res) => {
    const { session_id, content } = req.body;
    if (!session_id || !content) return res.status(400).json({ error: "Faltan datos" });

    const authorized = await verifyAgentToken(req);
    if (!authorized) return res.status(401).json({ error: "No autorizado" });

    try {
        const { data: existing } = await supabase
            .from('chat_sessions')
            .select('conversation')
            .eq('session_id', session_id)
            .single();

        const history = (existing && existing.conversation) ? existing.conversation : [];
        const replyAt = new Date().toISOString();
        history.push({
            role: 'assistant',
            content: AGENT_MARKER + content,
            timestamp: replyAt
        });

        const { error } = await supabase
            .from('chat_sessions')
            .upsert({
                session_id: session_id,
                conversation: history,
                updated_at: new Date()
            });

        if (error) throw error;

        console.log(`🧑‍💼 Respuesta de agente guardada para sesión ${session_id}`);
        await customerEmail.queueAgentReply(session_id, content, replyAt);
        res.json({ success: true });

    } catch (error) {
        console.error("❌ Error guardando respuesta de agente:", error);
        res.status(500).json({ error: "Error interno" });
    }
});

/* ==========================================================================
   🔓 DEVOLVER LA CONVERSACIÓN AL BOT (cerrar sesión de agente)
   ========================================================================== */
app.post("/api/chat/agent-close", async (req, res) => {
    const { session_id } = req.body;
    if (!session_id) return res.status(400).json({ error: "Faltan datos" });

    const authorized = await verifyAgentToken(req);
    if (!authorized) return res.status(401).json({ error: "No autorizado" });

    // Si después vuelve a pedir un agente, es una derivación nueva: se avisa otra vez.
    handoffNoticeSentAt.delete(session_id);

    try {
        const { data: existing } = await supabase
            .from('chat_sessions')
            .select('conversation')
            .eq('session_id', session_id)
            .single();

        const history = (existing && existing.conversation) ? existing.conversation : [];
        history.push({
            role: 'assistant',
            content: AGENT_CLOSE_MARKER + 'El agente ha cerrado la conversación. Si necesitas algo más, aquí estoy para ayudarte 😊',
            timestamp: new Date().toISOString()
        });

        const { error } = await supabase
            .from('chat_sessions')
            .upsert({
                session_id: session_id,
                conversation: history,
                updated_at: new Date()
            });

        if (error) throw error;

        console.log(`🔓 Conversación devuelta al bot: ${session_id}`);
        res.json({ success: true });

    } catch (error) {
        console.error("❌ Error cerrando sesión de agente:", error);
        res.status(500).json({ error: "Error interno" });
    }
});

/* ==========================================================================
   🔄 POLLING DE NUEVOS MENSAJES
   ========================================================================== */
   // El widget pregunta esto cada pocos segundos mientras el chat está abierto,
   // para detectar respuestas de agente sin necesidad de recargar la página.
app.get("/api/chat/updates", async (req, res) => {
    const { session_id, count, agent_only } = req.query;
    if (!session_id) return res.status(400).json({ error: "Falta session_id" });

    try {
        const { data, error } = await supabase
            .from('chat_sessions')
            .select('conversation')
            .eq('session_id', session_id)
            .single();

        if (error || !data) return res.json({ newMessages: [] });

        const known = parseInt(count, 10) || 0;
        let newMessages = (data.conversation || []).slice(known);
        // agent_only: el widget solo quiere lo que escribe (o cierra) un agente
        // y compara con lo que ya tiene, sin depender de contar mensajes.
        if (agent_only) {
            newMessages = newMessages.filter(m => typeof m?.content === 'string' &&
                (m.content.startsWith(AGENT_MARKER) || m.content.startsWith(AGENT_CLOSE_MARKER)));
        }
        res.json({ newMessages });

    } catch (error) {
        console.error("❌ Error en polling de updates:", error);
        res.status(500).json({ error: "Error interno" });
    }
});

/* ==========================================================================
   🚀 INICIO DEL SERVIDOR
   ========================================================================== */
// Estado del índice (útil para comprobar tras un deploy que el catálogo cargó).
app.get("/health", (req, res) => {
    res.json({ status: "ok", productsIndexed: aiIndex.length, faqsIndexed: faqIndex.length, lastSync });
});

// Fuerza una sincronización del catálogo al momento (producto recién subido que
// no quieres esperar a que entre en el ciclo automático). Requiere la variable
// ADMIN_TOKEN en el servidor y la cabecera x-admin-token con el mismo valor.
app.post("/api/admin/reindex", async (req, res) => {
    const expected = process.env.ADMIN_TOKEN;
    if (!expected) return res.status(503).json({ error: "ADMIN_TOKEN no configurado" });

    const given = String(req.headers["x-admin-token"] || "");
    const a = Buffer.from(given), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(401).json({ error: "No autorizado" });
    }

    try {
        const result = await syncCatalog();
        res.json({ ok: true, result: result || lastSync });
    } catch (error) {
        console.error("❌ Error en reindex manual:", error);
        res.status(500).json({ error: "Error sincronizando el catálogo" });
    }
});

app.listen(PORT, async () => {
    console.log(`🚀 Server en http://localhost:${PORT}`);
    // Lanzamos la indexación en segundo plano (No usamos await para no bloquear el arranque en Render)
    loadIndexes().catch(err => console.error("⚠️ Error en carga inicial:", err));
    startCatalogSync();
    customerEmail.start();

});