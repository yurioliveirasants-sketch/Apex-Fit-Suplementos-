// netlify/functions/api.js
// Runtime: Node.js 18+ (fetch nativo)
// Instale se for usar Supabase: npm install @supabase/supabase-js
const crypto = require('crypto');

// ==========================================================
// [ADICIONAR MANUALMENTE] - VARIÁVEIS DE AMBIENTE (.env no Netlify)
// ==========================================================
const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;           // Token de Produção/Teste do Mercado Pago
const MELHOR_ENVIO_TOKEN = process.env.MELHOR_ENVIO_TOKEN;     // Token Bearer da API do Melhor Envio
const CEP_ORIGEM = process.env.CEP_ORIGEM || "65130000";       // [ADICIONAR MANUALMENTE] Seu CEP de origem (ex: Paço do Lumiar/São Luís)
const EMAIL_CONTATO_APP = "contato@apexfitsuplementos.com.br"; // [ADICIONAR MANUALMENTE] Exigido no User-Agent do Melhor Envio

// Simulação de banco em memória (para testes rápidos).
// [ADICIONAR MANUALMENTE]: Substitua pelos métodos do seu Supabase / PostgreSQL / Firestore em produção.
const DB = global.__APEX_DB || {
  clientes: new Map(), // key: cpf
  pedidos: new Map(),  // key: numero_pedido
  seqCliente: 1,
  seqPedido: 1,
};
global.__APEX_DB = DB;

// Helper para gerar IDs padronizados
function gerarIdCliente(seq) {
  const ano = new Date().getFullYear();
  return `CLI-${ano}-${String(seq).padStart(4, '0')}`;
}
function gerarNumeroPedido(seq) {
  const ano = new Date().getFullYear();
  return `PED-${ano}-${String(seq).padStart(5, '0')}`;
}

// Helper de resposta JSON
const json = (statusCode, body) => ({
  statusCode,
  headers: {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  },
  body: JSON.stringify(body),
});

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") return json(200, { ok: true });

  const path = event.path.replace("/.netlify/functions/api", "");
  const body = event.body ? JSON.parse(event.body) : {};

  try {
    // ------------------------------------------------------
    // ROTA 1: CÁLCULO DE FRETE MULTI-ITENS (MELHOR ENVIO)
    // POST /api/frete
    // ------------------------------------------------------
    if (path === "/frete" && event.httpMethod === "POST") {
      const { cep_destino, itens } = body;
      const cepLimpo = (cep_destino || "").replace(/\D/g, "");
      if (cepLimpo.length !== 8 || !Array.isArray(itens) || itens.length === 0) {
        return json(400, { erro: "CEP de destino ou itens inválidos." });
      }

      // Monta a lista de produtos com peso/dimensões reais para a API do Melhor Envio
      const products = itens.map((item) => ({
        id: item.sku,
        width: Number(item.largura_cm) || 15,
        height: Number(item.altura_cm) || 15,
        length: Number(item.comprimento_cm) || 15,
        weight: Number(item.peso_kg) || 0.5,
        insurance_value: Number(item.preco),
        quantity: Number(item.quantidade),
      }));

      // [ADICIONAR MANUALMENTE] - Se ainda não tiver token do Melhor Envio, retorna simulação
      if (!MELHOR_ENVIO_TOKEN) {
        return json(200, {
          simulado: true,
          opcoes: [
            { id: "pac", nome: "Correios PAC", preco: 28.90, prazo: 7 },
            { id: "sedex", nome: "Correios SEDEX", preco: 49.90, prazo: 3 },
            { id: "jadlog", nome: "Jadlog .Package", preco: 32.50, prazo: 6 },
          ],
        });
      }

      const resp = await fetch("https://www.melhorenvio.com.br/api/v2/me/shipment/calculate", {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
          "Authorization": `Bearer ${MELHOR_ENVIO_TOKEN}`,
          "User-Agent": `ApexFitSuplementos (${EMAIL_CONTATO_APP})`,
        },
        body: JSON.stringify({
          from: { postal_code: CEP_ORIGEM },
          to: { postal_code: cepLimpo },
          products,
        }),
      });

      const data = await resp.json();
      const opcoes = (Array.isArray(data) ? data : [])
        .filter((s) => !s.error && s.custom_price)
        .map((s) => ({
          id: String(s.id),
          nome: `${s.company?.name || ""} ${s.name}`.trim(),
          preco: Number(s.custom_price),
          prazo: Number(s.custom_delivery_time),
        }));

      return json(200, { simulado: false, opcoes });
    }

    // ------------------------------------------------------
    // ROTA 2: CRIAR PEDIDO + COBRANÇA (MERCADO PAGO)
    // POST /api/checkout
    // ------------------------------------------------------
    if (path === "/checkout" && event.httpMethod === "POST") {
      const { cliente, endereco, itens, frete, pagamento } = body;
      const cpfLimpo = (cliente?.cpf || "").replace(/\D/g, "");
      if (!cpfLimpo || !cliente?.email || !itens?.length || !frete) {
        return json(400, { erro: "Dados obrigatórios incompletos." });
      }

      // 1) Busca ou cria ID do Cliente vinculado ao CPF/E-mail
      let registroCliente = DB.clientes.get(cpfLimpo);
      if (!registroCliente) {
        registroCliente = {
          id_cliente: gerarIdCliente(DB.seqCliente++),
          nome: cliente.nome,
          email: cliente.email,
          cpf: cpfLimpo,
          whatsapp: cliente.whatsapp,
        };
        DB.clientes.set(cpfLimpo, registroCliente);
      }

      // 2) Calcula totais no BACK-END (nunca confie apenas no total vindo do front-end)
      const subtotal = itens.reduce((acc, i) => acc + Number(i.preco) * Number(i.quantidade), 0);
      const valorFrete = Number(frete.preco);
      const total = Number((subtotal + valorFrete).toFixed(2));

      // 3) Gera Número do Pedido sequencial
      const numero_pedido = gerarNumeroPedido(DB.seqPedido++);

      // 4) Cria cobrança no Mercado Pago (com external_reference = numero_pedido)
      let payment_id = `SIM-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      let pixData = null;
      let statusInicial = "aguardando_pagamento";

      if (MP_ACCESS_TOKEN) {
        const mpPayload = {
          transaction_amount: total,
          description: `Pedido ${numero_pedido} - Apex Fit Suplementos`,
          external_reference: numero_pedido, // Vínculo obrigatório para Webhook e conciliação
          payer: {
            email: cliente.email,
            first_name: cliente.nome.split(" ")[0],
            last_name: cliente.nome.split(" ").slice(1).join(" ") || "Cliente",
            identification: { type: "CPF", number: cpfLimpo },
          },
        };

        if (pagamento.metodo === "pix") {
          mpPayload.payment_method_id = "pix";
        } else {
          // [ADICIONAR MANUALMENTE] Em produção, use o token de cartão gerado pelo MercadoPago.js SDK no front-end
          mpPayload.token = pagamento.card_token;
          mpPayload.installments = Number(pagamento.parcelas) || 1;
          mpPayload.payment_method_id = pagamento.payment_method_id || "visa";
        }

        const mpResp = await fetch("https://api.mercadopago.com/v1/payments", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${MP_ACCESS_TOKEN}`,
            "X-Idempotency-Key": numero_pedido,
          },
          body: JSON.stringify(mpPayload),
        });

        const mpData = await mpResp.json();
        if (!mpResp.ok) {
          return json(400, { erro: mpData.message || "Erro ao processar pagamento no Mercado Pago." });
        }

        payment_id = String(mpData.id);
        statusInicial = mpData.status === "approved" ? "pago" : "aguardando_pagamento";

        if (pagamento.metodo === "pix") {
          pixData = {
            qr_code: mpData.point_of_interaction?.transaction_data?.qr_code,
            qr_code_base64: mpData.point_of_interaction?.transaction_data?.qr_code_base64,
          };
        }
      } else {
        // Modo simulação (para você testar todo o fluxo sem token)
        if (pagamento.metodo === "pix") {
          pixData = {
            qr_code: `00020126580014BR.GOV.BCB.PIX0136APEXFIT-${numero_pedido}520400005303986540${total.toFixed(2)}5802BR`,
            qr_code_base64: null,
          };
        } else {
          statusInicial = "pago";
        }
      }

      // 5) Salva o Pedido completo no banco de dados
      const pedido = {
        numero_pedido,
        id_cliente: registroCliente.id_cliente,
        payment_id,
        metodo_pagamento: pagamento.metodo,
        status: statusInicial,
        subtotal,
        valor_frete: valorFrete,
        transportadora: frete.nome,
        total,
        cep: endereco.cep,
        endereco_completo: `${endereco.rua}, ${endereco.numero} ${endereco.complemento || ""} - ${endereco.bairro}, ${endereco.cidade}/${endereco.estado}`.trim(),
        codigo_rastreio: null, // Atualizado posteriormente após o envio
        itens,
        criado_em: new Date().toISOString(),
      };
      DB.pedidos.set(numero_pedido, pedido);

      return json(200, {
        numero_pedido,
        id_cliente: registroCliente.id_cliente,
        payment_id,
        status: statusInicial,
        total,
        pix: pixData,
        skus: itens.map((i) => `${i.sku} (${i.quantidade}x)`),
      });
    }

    // ------------------------------------------------------
    // ROTA 3: CONSULTA DE STATUS (POLLING DO PIX)
    // GET /api/pedido-status?numero_pedido=PED-2026-00001
    // ------------------------------------------------------
    if (path === "/pedido-status" && event.httpMethod === "GET") {
      const numero = event.queryStringParameters?.numero_pedido;
      const pedido = DB.pedidos.get(numero);
      if (!pedido) return json(404, { erro: "Pedido não encontrado." });

      return json(200, {
        numero_pedido: pedido.numero_pedido,
        status: pedido.status,
        codigo_rastreio: pedido.codigo_rastreio,
      });
    }

    // ------------------------------------------------------
    // ROTA 4: WEBHOOK DO MERCADO PAGO
    // POST /api/webhook
    // ------------------------------------------------------
    if (path === "/webhook" && event.httpMethod === "POST") {
      const paymentId = body?.data?.id || event.queryStringParameters?.id;
      if (!paymentId) return json(200, { recebido: true });

      if (MP_ACCESS_TOKEN) {
        const mpResp = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
          headers: { "Authorization": `Bearer ${MP_ACCESS_TOKEN}` },
        });
        const payment = await mpResp.json();
        const numeroPedido = payment?.external_reference;

        if (numeroPedido && DB.pedidos.has(numeroPedido)) {
          const pedido = DB.pedidos.get(numeroPedido);
          if (payment.status === "approved") {
            pedido.status = "pago";
            pedido.atualizado_em = new Date().toISOString();
          } else if (payment.status === "rejected" || payment.status === "cancelled") {
            pedido.status = "cancelado";
            pedido.atualizado_em = new Date().toISOString();
          }
          DB.pedidos.set(numeroPedido, pedido);
        }
      }

      return json(200, { ok: true });
    }

    return json(404, { erro: "Rota não encontrada." });
  } catch (err) {
    console.error(err);
    return json(500, { erro: "Erro interno no servidor." });
  }
};
