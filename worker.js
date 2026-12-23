// Servidor da loja Montvern (Cloudflare Worker).
// - /api/frete      calcula o frete no Melhor Envio
// - /api/checkout   cria o pagamento no Mercado Pago e guarda o pedido
// - /api/mp-webhook recebe os avisos de pagamento do Mercado Pago
// - /pedidos        painel de pedidos do dono da loja (com senha)
//
// Segredos (Cloudflare > projeto montvern > Settings > Variables and secrets):
//   MP_ACCESS_TOKEN  chave de acesso do Mercado Pago
//   ME_TOKEN         token do Melhor Envio
//   ME_EMAIL         e-mail da conta do Melhor Envio
//   CEP_ORIGEM       CEP de onde as peças saem
//   ADMIN_SENHA      senha do painel /pedidos

import { DurableObject } from "cloudflare:workers";

const MP_URL = "https://api.mercadopago.com";
// Tira espaços e quebras de linha que vêm junto ao colar a chave.
const tok = (v) => String(v || "").trim();
const ME_URL = "https://melhorenvio.com.br";

export class Pedidos extends DurableObject {
  async salvar(p) { await this.ctx.storage.put("p:" + p.codigo, p); }
  async atualizar(codigo, mudanca) {
    const p = await this.ctx.storage.get("p:" + codigo);
    if (!p) return null;
    Object.assign(p, mudanca, { atualizado: Date.now() });
    await this.ctx.storage.put("p:" + codigo, p);
    return p;
  }
  async listar() {
    const m = await this.ctx.storage.list({ prefix: "p:", reverse: true, limit: 500 });
    return [...m.values()];
  }
}

const json = (dados, status = 200) =>
  new Response(JSON.stringify(dados), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const so = (s) => String(s ?? "").replace(/\D/g, "");
const txt = (s, max = 120) => String(s ?? "").trim().slice(0, max);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const brl = (v) => Number(v).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const loja = (env) => env.PEDIDOS.get(env.PEDIDOS.idFromName("loja"));

let catalogo = null;
async function produtos(env, req) {
  if (!catalogo) catalogo = await (await env.ASSETS.fetch(new Request(new URL("/produtos.json", req.url)))).json();
  return catalogo;
}

function cpfValido(c) {
  c = so(c);
  if (c.length !== 11 || /^(\d)\1+$/.test(c)) return false;
  for (const n of [9, 10]) {
    let s = 0;
    for (let i = 0; i < n; i++) s += +c[i] * (n + 1 - i);
    if (((s * 10) % 11) % 10 !== +c[n]) return false;
  }
  return true;
}

// Confere os itens do carrinho contra o catálogo (o preço vem sempre do servidor).
async function conferirItens(env, req, itens) {
  if (!Array.isArray(itens) || !itens.length || itens.length > 20) throw new Error("Carrinho inválido.");
  const cat = await produtos(env, req);
  return itens.map((i) => {
    const p = cat.find((x) => x.id === i.id);
    const q = Math.floor(+i.q);
    if (!p || p.preco == null) throw new Error("Produto indisponível.");
    if (i.s != null && !p.tamanhos.includes(i.s)) throw new Error("Tamanho indisponível.");
    if (!(q >= 1 && q <= 10)) throw new Error("Quantidade inválida.");
    return { p, s: i.s, q };
  });
}

async function cotarFrete(env, cep, linhas) {
  if (!env.ME_TOKEN || !env.CEP_ORIGEM) throw new Error("Frete automático ainda não configurado.");
  const r = await fetch((env.ME_URL || ME_URL) + "/api/v2/me/shipment/calculate", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: "Bearer " + tok(env.ME_TOKEN),
      "User-Agent": `Montvern (${env.ME_EMAIL || "loja"})`,
    },
    body: JSON.stringify({
      from: { postal_code: so(env.CEP_ORIGEM) },
      to: { postal_code: cep },
      products: linhas.map(({ p, q }) => ({
        id: p.id, width: p.pacote.largura, height: p.pacote.altura, length: p.pacote.comprimento,
        weight: p.pacote.peso, insurance_value: p.preco, quantity: q,
      })),
      options: { receipt: false, own_hand: false },
    }),
  });
  if (!r.ok) throw new Error("Não foi possível calcular o frete agora.");
  const lista = await r.json();
  return (Array.isArray(lista) ? lista : [])
    // Só Correios (PAC, SEDEX, Mini Envios): tudo pode ser postado em qualquer agência.
    .filter((o) => /correios/i.test(o.company?.name || ""))
    .filter((o) => !o.error && (o.custom_price || o.price))
    .map((o) => {
      const f = o.custom_delivery_range || o.delivery_range || {};
      const min = f.min ?? o.custom_delivery_time ?? o.delivery_time, max = f.max ?? min;
      return {
        id: String(o.id),
        nome: `${o.company?.name || ""} ${o.name || ""}`.trim(),
        preco: Math.round(parseFloat(o.custom_price || o.price) * 100) / 100,
        prazo: min == null ? "" : min === max ? `${min} dias úteis` : `${min} a ${max} dias úteis`,
      };
    })
    .sort((a, b) => a.preco - b.preco)
    .slice(0, 5);
}

async function apiFrete(req, env) {
  const b = await req.json().catch(() => ({}));
  const cep = so(b.cep);
  if (cep.length !== 8) return json({ erro: "CEP inválido." }, 400);
  try {
    const linhas = await conferirItens(env, req, b.itens);
    const opcoes = await cotarFrete(env, cep, linhas);
    if (!opcoes.length) return json({ erro: "Nenhuma opção de entrega para este CEP." }, 422);
    return json({ opcoes });
  } catch (e) { return json({ erro: e.message }, 422); }
}

async function apiCheckout(req, env) {
  if (!env.MP_ACCESS_TOKEN) return json({ erro: "Pagamento online ainda não configurado." }, 503);
  const b = await req.json().catch(() => ({}));
  const c = b.cliente || {}, e = b.endereco || {};
  const cli = { nome: txt(c.nome, 80), email: txt(c.email, 120), telefone: so(c.telefone), cpf: so(c.cpf) };
  const end = { cep: so(e.cep), rua: txt(e.rua), numero: txt(e.numero, 12), complemento: txt(e.complemento, 60), bairro: txt(e.bairro, 60), cidade: txt(e.cidade, 60), uf: txt(e.uf, 2).toUpperCase() };
  if (cli.nome.split(/\s+/).length < 2) return json({ erro: "Informe nome e sobrenome." }, 400);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cli.email)) return json({ erro: "E-mail inválido." }, 400);
  if (cli.telefone.length < 10 || cli.telefone.length > 11) return json({ erro: "Telefone inválido." }, 400);
  if (!cpfValido(cli.cpf)) return json({ erro: "CPF inválido." }, 400);
  if (end.cep.length !== 8 || !end.rua || !end.numero || !end.bairro || !end.cidade || end.uf.length !== 2) return json({ erro: "Endereço incompleto." }, 400);

  let linhas, frete;
  try {
    linhas = await conferirItens(env, req, b.itens);
    frete = (await cotarFrete(env, end.cep, linhas)).find((o) => o.id === String(b.frete));
  } catch (err) { return json({ erro: err.message }, 422); }
  if (!frete) return json({ erro: "Escolha uma opção de frete." }, 400);

  // Sempre https: o Mercado Pago recusa voltar para endereços http.
  const u0 = new URL(req.url);
  const origem = /^(localhost|127\.)/.test(u0.hostname) ? u0.origin : "https://" + u0.host;
  const codigo = "MV" + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 4).toUpperCase();
  const subtotal = linhas.reduce((s, l) => s + l.p.preco * l.q, 0);
  const [nome, ...resto] = cli.nome.split(/\s+/);
  const pedido = {
    codigo, criado: Date.now(), status: "Aguardando pagamento", cliente: cli, endereco: end,
    itens: linhas.map(({ p, s, q }) => ({ id: p.id, nome: p.nome, tamanho: s, q, preco: p.preco })),
    frete, subtotal: Math.round(subtotal * 100) / 100, total: Math.round((subtotal + frete.preco) * 100) / 100,
  };

  const prefBody = {
      items: linhas.map(({ p, s, q }) => ({
        id: p.id, title: `${p.nome} - Tam. ${s}`, description: p.desc, category_id: "fashion",
        picture_url: `${origem}/${p.id}-${String(p.capa[0]).padStart(2, "0")}.jpg`,
        quantity: q, unit_price: p.preco, currency_id: "BRL",
      })),
      shipments: { cost: frete.preco, mode: "not_specified" },
      payer: {
        name: nome, surname: resto.join(" "), email: cli.email,
        phone: { area_code: cli.telefone.slice(0, 2), number: cli.telefone.slice(2) },
        identification: { type: "CPF", number: cli.cpf },
        address: { zip_code: end.cep, street_name: end.rua, ...(/^\d+$/.test(end.numero) ? { street_number: +end.numero } : {}) },
      },
      external_reference: codigo,
      statement_descriptor: "MONTVERN",
      notification_url: `${origem}/api/mp-webhook`,
      back_urls: {
        success: `${origem}/?retorno=sucesso&pedido=${codigo}`,
        pending: `${origem}/?retorno=pendente&pedido=${codigo}`,
        failure: `${origem}/?retorno=falha&pedido=${codigo}`,
      },
      auto_return: "approved",
      metadata: { pedido: codigo },
  };
  const criar = (corpo, chave) => fetch((env.MP_URL || MP_URL) + "/checkout/preferences", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok(env.MP_ACCESS_TOKEN), "X-Idempotency-Key": chave },
    body: JSON.stringify(corpo),
  });
  let r = await criar(prefBody, codigo);
  let pref = await r.json().catch(() => ({}));
  if (r.status === 400 && /auto_return|back_url/i.test(JSON.stringify(pref))) {
    // Se o Mercado Pago implicar com a volta automática, cria sem ela:
    // o cliente volta para a loja pelo botão "Voltar à loja".
    const { auto_return, ...semAuto } = prefBody;
    r = await criar(semAuto, codigo + "-2");
    pref = await r.json().catch(() => ({}));
  }
  if (!r.ok || !pref.init_point) {
    console.error("Mercado Pago recusou a preferência", r.status, JSON.stringify(pref));
    const motivo = r.status === 401 || r.status === 403
      ? "chave do Mercado Pago inválida ou sem permissão"
      : String(pref.message || pref.error || "erro " + r.status).slice(0, 160);
    return json({ erro: `Não foi possível iniciar o pagamento (Mercado Pago ${r.status}: ${motivo}).`, whatsapp: true }, 502);
  }
  await loja(env).salvar({ ...pedido, mp_preferencia: pref.id });
  return json({ url: pref.init_point, codigo });
}

const STATUS = {
  approved: "Pago", authorized: "Pago", pending: "Aguardando pagamento", in_process: "Aguardando pagamento",
  in_mediation: "Em disputa", rejected: "Pagamento recusado", cancelled: "Cancelado", refunded: "Estornado", charged_back: "Estornado",
};

async function apiWebhook(req, env) {
  const u = new URL(req.url);
  const b = await req.json().catch(() => ({}));
  const tipo = b.type || b.topic || u.searchParams.get("type") || u.searchParams.get("topic");
  const id = b.data?.id || u.searchParams.get("data.id") || u.searchParams.get("id");
  if (tipo === "payment" && id && env.MP_ACCESS_TOKEN) {
    // Confirma direto no Mercado Pago: nunca confia só no aviso recebido.
    const r = await fetch(`${env.MP_URL || MP_URL}/v1/payments/${encodeURIComponent(id)}`, { headers: { Authorization: "Bearer " + tok(env.MP_ACCESS_TOKEN) } });
    if (r.ok) {
      const pg = await r.json();
      if (pg.external_reference) {
        await loja(env).atualizar(pg.external_reference, {
          status: STATUS[pg.status] || pg.status, mp_pagamento: String(pg.id),
          pago_com: pg.payment_type_id || "", pago_em: pg.date_approved || "",
        });
      }
    }
  }
  return new Response("ok");
}

function autorizado(req, env) {
  if (!env.ADMIN_SENHA) return false;
  const h = req.headers.get("authorization") || "";
  if (!h.startsWith("Basic ")) return false;
  try { return atob(h.slice(6)).split(":").slice(1).join(":") === env.ADMIN_SENHA; } catch { return false; }
}

async function painel(req, env) {
  if (!autorizado(req, env)) {
    return new Response(env.ADMIN_SENHA ? "Senha necessária" : "Defina o segredo ADMIN_SENHA no Cloudflare.", {
      status: 401, headers: { "WWW-Authenticate": 'Basic realm="Pedidos Montvern", charset="UTF-8"' },
    });
  }
  if (req.method === "POST") {
    const f = await req.formData();
    await loja(env).atualizar(txt(f.get("codigo"), 40), { status: "Enviado", rastreio: txt(f.get("rastreio"), 60) });
    return Response.redirect(new URL("/pedidos", req.url).toString(), 303);
  }
  const lista = await loja(env).listar();
  const data = (t) => new Date(t).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  const cards = lista.map((p) => `
<article class="${p.status === "Pago" ? "pago" : p.status === "Enviado" ? "env" : ""}">
 <header><b>${esc(p.codigo)}</b><span class="st">${esc(p.status)}</span></header>
 <p class="m">${data(p.criado)} · Total ${brl(p.total)} (frete ${brl(p.frete.preco)}, ${esc(p.frete.nome)})</p>
 <ul>${p.itens.map((i) => `<li>${i.q}x ${esc(i.nome)}, tam. ${esc(i.tamanho)}</li>`).join("")}</ul>
 <p><b>${esc(p.cliente.nome)}</b><br>${esc(p.cliente.email)} · ${esc(p.cliente.telefone)} · CPF ${esc(p.cliente.cpf)}<br>
 ${esc(p.endereco.rua)}, ${esc(p.endereco.numero)}${p.endereco.complemento ? " - " + esc(p.endereco.complemento) : ""}, ${esc(p.endereco.bairro)}<br>
 ${esc(p.endereco.cidade)}/${esc(p.endereco.uf)} · CEP ${esc(p.endereco.cep)}</p>
 ${p.rastreio ? `<p>Rastreio: <b>${esc(p.rastreio)}</b></p>` : ""}
 ${p.status === "Pago" ? `<form method="post"><input type="hidden" name="codigo" value="${esc(p.codigo)}"><input name="rastreio" placeholder="Código de rastreio" aria-label="Código de rastreio"><button>Marcar como enviado</button></form>` : ""}
 <a href="https://wa.me/55${esc(p.cliente.telefone)}" target="_blank" rel="noopener">WhatsApp do cliente</a>
</article>`).join("");
  return new Response(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Pedidos Montvern</title>
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#f4f4f2;color:#111}main{max-width:820px;margin:0 auto;padding:24px 16px}h1{text-transform:uppercase;letter-spacing:.06em;font-size:24px}
article{background:#fff;border:1px solid #e3e3e3;padding:16px 18px;margin:0 0 14px;border-left:4px solid #bbb}article.pago{border-left-color:#1f5e3b}article.env{border-left-color:#1b2a4a;opacity:.8}
header{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}.st{font-size:13px;text-transform:uppercase;letter-spacing:.06em}.m{color:#666;font-size:14px;margin:4px 0}
ul{margin:8px 0;padding-left:20px}form{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}input{flex:1;min-width:180px;min-height:44px;font-size:16px;padding:0 10px;border:1px solid #ccc}
button{min-height:44px;padding:0 16px;background:#111;color:#fff;border:0;font-size:14px}a{color:#111}</style></head>
<body><main><h1>Pedidos Montvern</h1><p class="m">${lista.length} pedido(s). Os pagos aparecem com faixa verde.</p>${cards || "<p>Nenhum pedido ainda.</p>"}</main></body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const { pathname } = url;
    // Manda quem entrou por http:// para https:// (endereço seguro).
    if (url.protocol === "http:" && !/^(localhost|127\.)/.test(url.hostname)) {
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    try {
      if (pathname === "/api/frete" && req.method === "POST") return await apiFrete(req, env);
      if (pathname === "/api/checkout" && req.method === "POST") return await apiCheckout(req, env);
      if (pathname === "/api/mp-webhook") return await apiWebhook(req, env);
      if (pathname === "/pedidos") return await painel(req, env);
    } catch (e) {
      console.error(e);
      return json({ erro: "Erro inesperado. Tente de novo." }, 500);
    }
    return env.ASSETS.fetch(req);
  },
};
