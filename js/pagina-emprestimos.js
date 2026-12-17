// Empréstimos: o que eu devo (peguei emprestado) e o que me devem (emprestei ou paguei por alguém).
// Cada pagamento registrado aqui vira um lançamento do mês e abate do que falta.

import { moeda, pct, escapeHtml, mesAtual, dataBR, mesRefBR, parseValor, arred, formatarDescricao, rotulo } from './util.js';
import { enviar, backendConfigurado } from './api.js';
import { valoresUsados, normalizarDespesa, normalizarReceita } from './model.js';
import { FORMAS, FORMAS_RECEITA } from './classifier.js';
import { DIRECOES, JUROS, movimentosDe, situacao, totalCombinado, nomePagamento, nomeRecebimento, nomeEntrada, normalizarEmprestimo, ehEntradaDeEmprestimo } from './emprestimos.js';
import { toast, $, $$ } from './ui.js';

let novoAberto = false;
let direcaoNova = DIRECOES.PEGUEI;
let pagandoId = null; // empréstimo com o formulário de pagamento aberto
let historicoAberto = new Set();
let salvando = false;

const hojeISO = () => new Date().toISOString().slice(0, 10);
const deISO = (iso) => {
  const [a, m, d] = iso.split('-').map(Number);
  return { data: dataBR({ ano: a, mes: m, dia: d }), mesRef: `${a}-${String(m).padStart(2, '0')}` };
};
const novoId = () => `EMP-${Date.now().toString(36).toUpperCase()}`;
const opcoes = (lista, atual) => lista.map((v) => `<option ${v === atual ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('');

export function renderEmprestimos(raiz, app) {
  const { dados } = app.estado;
  if (!dados) {
    raiz.innerHTML = '<div class="vazio">Carregando…</div>';
    return;
  }
  const emprestimos = dados.emprestimos || [];
  const movs = movimentosDe(emprestimos, dados);
  const itens = emprestimos.map((e) => ({ e, movs: movs.get(e.id) || [], s: situacao(e, movs.get(e.id) || []) }));
  const abertos = (dir) => itens.filter((x) => x.e.direcao === dir && !x.e.encerrado && !x.s.quitado);
  const fechados = itens.filter((x) => x.e.encerrado || x.s.quitado);
  const soma = (lista, campo) => lista.reduce((t, x) => t + x.s[campo], 0);
  const devo = abertos(DIRECOES.PEGUEI);
  const meDevem = abertos(DIRECOES.EMPRESTEI);
  const mes = mesAtual();
  const pagoNoMes = itens.filter((x) => x.e.direcao === DIRECOES.PEGUEI).flatMap((x) => x.movs).filter((m) => m.mesRef === mes).reduce((t, m) => t + Math.abs(m.valor), 0);

  // O que já foi digitado nos formulários sobrevive ao redesenho (trocar o tipo, abrir outro cartão, atualização automática)
  const pagandoAntes = $('.emp-pagar', raiz)?.closest('[data-emp]')?.dataset.emp;
  const digitado = $$(`.emp-form [id]${pagandoAntes === pagandoId ? ', .emp-pagar [id]' : ''}`, raiz)
    .filter((c) => 'value' in c)
    .map((c) => [c.id, c.type === 'checkbox' ? c.checked : c.value]);

  raiz.innerHTML = `
    <div class="cabecalho-pagina">
      <div><h1 style="font-size:22px;margin:0">Empréstimos</h1><div class="sub-periodo">O que você deve e o que te devem</div></div>
      <button class="btn btn-primario" id="emp-novo" ${novoAberto ? 'hidden' : ''}>+ Novo empréstimo</button>
    </div>
    ${backendConfigurado() ? '' : '<div class="aviso"><div>Para registrar empréstimos, conecte o backend da planilha em Configurações.</div></div>'}
    ${novoAberto ? formularioNovo(dados) : ''}

    <section class="kpis kpis-3">
      ${kpi('Eu devo', soma(devo, 'falta'), devo.length ? `${devo.length} empréstimo(s) em aberto${soma(devo, 'juros') > 0.005 ? ` · ${moeda(soma(devo, 'juros'))} de juros até agora` : ''}` : 'nada em aberto', 'neg')}
      ${kpi('Me devem', soma(meDevem, 'falta'), meDevem.length ? `${meDevem.length} pessoa(s) para receber` : 'nada a receber', 'pos')}
      ${kpi('Pago em empréstimos este mês', pagoNoMes, 'entra nas despesas do mês')}
    </section>

    ${secao('Eu devo', 'Peguei emprestado · cada pagamento vira uma despesa do mês', devo, 'Nenhum empréstimo em aberto.', DIRECOES.PEGUEI)}
    ${secao('Me devem', 'Emprestei ou paguei por alguém · cada valor recebido entra como reembolso', meDevem, 'Ninguém te deve no momento.', DIRECOES.EMPRESTEI)}
    ${fechados.length ? `<details class="card emp-fechados"><summary>Quitados e encerrados <span class="badge">${fechados.length}</span></summary>${fechados.map((x) => cartaoEmprestimo(x)).join('')}</details>` : ''}
    <p class="small muted" style="margin-top:12px">Dica: no Importar, dê à entrada do dinheiro o nome <b>“Empréstimo Fulano”</b> (não conta como renda), aos pagamentos <b>“Pagamento Empréstimo Fulano”</b> e ao que receber de volta <b>“Reembolso Fulano”</b> — eles são somados aqui automaticamente.</p>`;

  ligar(raiz, app, itens);
  for (const [id, v] of digitado) {
    const c = raiz.querySelector(`#${id}`);
    if (!c || c.tagName === 'DATALIST') continue;
    if (c.type === 'checkbox') c.checked = v;
    else if (c.tagName !== 'SELECT' || [...c.options].some((o) => (o.value || o.text) === v)) c.value = v;
    c.dispatchEvent(new Event(c.type === 'checkbox' ? 'change' : 'input', { bubbles: true }));
  }
}

function kpi(rotuloKpi, valor, info, cor = '') {
  return `<div class="card kpi"><div class="rotulo">${escapeHtml(rotuloKpi)}</div><div class="valor ${valor > 0.005 ? cor : ''}">${moeda(valor)}</div><div class="delta">${escapeHtml(info)}</div></div>`;
}

function secao(titulo, sub, lista, vazio, direcao) {
  const botao = `<button class="btn btn-sm ${lista.length ? '' : 'btn-primario'}" data-novo-dir="${direcao}">+ Cadastrar</button>`;
  return `<section class="card" style="margin-bottom:12px">
    <div class="card-titulo emp-secao-titulo"><div><h2>${titulo}</h2><span class="sub">${sub}</span></div>${botao}</div>
    ${lista.length ? lista.map((x) => cartaoEmprestimo(x)).join('') : `<div class="vazio" style="padding:8px 0">${vazio}</div>`}
  </section>`;
}

function textoJuros(e) {
  if (e.jurosTipo === 'PERCENTUAL') return `${String(e.juros).replace('.', ',')}% de juros`;
  if (e.jurosTipo === 'PERCENTUAL_MES') return `${String(e.juros).replace('.', ',')}% ao mês`;
  if (e.jurosTipo === 'VALOR') return `${moeda(e.juros)} de juros`;
  return 'sem juros';
}

function cartaoEmprestimo({ e, movs, s }) {
  const peguei = e.direcao === DIRECOES.PEGUEI;
  const fechado = e.encerrado || s.quitado;
  const verbo = peguei ? 'Pago' : 'Recebido';
  const lista = [...movs].sort((a, b) => ((a.mesRef || '') < (b.mesRef || '') ? 1 : -1));
  return `<div class="emp-item" data-emp="${escapeHtml(e.id)}">
    <div class="emp-topo">
      <div class="emp-quem">
        <b>${escapeHtml(e.pessoa)}</b>${e.descricao ? ` <span class="muted">· ${escapeHtml(e.descricao)}</span>` : ''}
        <div class="small muted">${peguei ? 'Peguei' : 'Emprestei'} ${moeda(e.valor)} em ${escapeHtml(e.data || '—')} · ${textoJuros(e)}${e.encerrado ? ' · <span class="badge">encerrado</span>' : s.quitado ? ' · <span class="badge badge-good">quitado</span>' : ''}</div>
      </div>
      <div class="emp-falta"><div class="small muted">${fechado ? 'Falta' : peguei ? 'Falta pagar' : 'Falta receber'}</div><b class="num ${!fechado ? (peguei ? 'neg' : 'pos') : ''}">${moeda(s.falta)}</b></div>
    </div>
    <div class="emp-barra" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(s.progresso * 100)}" aria-label="${verbo} ${pct(s.progresso)}"><span style="width:${(s.progresso * 100).toFixed(1)}%;background:${peguei ? 'var(--despesa)' : 'var(--receita)'}"></span></div>
    <div class="emp-rodape">
      <span class="small text-2">${verbo} <b class="num">${moeda(s.pago)}</b> de <b class="num">${moeda(s.total)}</b>${s.juros > 0.005 ? ` <span class="muted">(${moeda(e.valor)} + ${moeda(s.juros)} de juros${e.jurosTipo === 'PERCENTUAL_MES' ? ' até agora' : ''})</span>` : ''}</span>
      <span class="emp-acoes">
        ${movs.length ? `<button class="btn btn-ghost btn-sm" data-historico="${escapeHtml(e.id)}" aria-expanded="${historicoAberto.has(e.id)}">${historicoAberto.has(e.id) ? 'Esconder' : 'Ver'} ${peguei ? 'pagamentos' : 'recebimentos'} (${movs.length})</button>` : ''}
        ${!fechado && pagandoId !== e.id ? `<button class="btn btn-sm btn-primario" data-pagar="${escapeHtml(e.id)}">${peguei ? 'Registrar pagamento' : 'Registrar recebimento'}</button>` : ''}
        <button class="btn btn-ghost btn-sm" data-encerrar="${escapeHtml(e.id)}" title="${e.encerrado ? 'Volta a acompanhar este empréstimo' : 'Para de acompanhar (ex.: dívida perdoada). Os pagamentos já lançados continuam.'}">${e.encerrado ? 'Reabrir' : 'Encerrar'}</button>
        <button class="btn btn-ghost btn-sm btn-perigo" data-excluir="${escapeHtml(e.id)}" title="Apaga o empréstimo (os pagamentos já lançados continuam na planilha)">Excluir</button>
      </span>
    </div>
    ${historicoAberto.has(e.id) && movs.length ? `<ul class="emp-historico">${lista.map((m) => `<li><span class="num">${escapeHtml(m.vencimento || (m.mesRef ? mesRefBR(m.mesRef) : ''))}</span><span>${escapeHtml(peguei ? m.nome : `${m.tipo}${m.nome ? ` · ${m.nome}` : ''}`)}</span><b class="num">${moeda(Math.abs(m.valor))}</b></li>`).join('')}</ul>` : ''}
    ${pagandoId === e.id ? formularioPagamento(e, s) : ''}
  </div>`;
}

// ───────────── Formulários ─────────────

let ctxDados = null;
const tiposDespesa = () => valoresUsados(ctxDados.despesas, 'tipo').sort((a, b) => a.localeCompare(b, 'pt-BR'));
const titulares = () => valoresUsados([...ctxDados.receitas, ...(ctxDados.entradasEmprestimo || [])], 'nome');
const bancos = () => valoresUsados([...ctxDados.despesas, ...ctxDados.receitas], 'instituicao');
// tipo usado nos pagamentos: um tipo de dívida que já exista na planilha, senão "EMPRÉSTIMO"
const tipoDosPagamentos = () => tiposDespesa().find((t) => /EMPREST|DIVIDA/.test(rotulo(t))) || 'EMPRÉSTIMO';

function formularioNovo(dados) {
  ctxDados = dados;
  const peguei = direcaoNova === DIRECOES.PEGUEI;
  const pessoas = valoresUsados(dados.emprestimos || [], 'pessoa');
  return `<section class="card emp-form" id="emp-form-novo" style="margin-bottom:12px">
    <div class="card-titulo"><h2>Novo empréstimo</h2>
      <div class="seg" role="group" aria-label="Tipo de empréstimo">
        <button data-direcao="PEGUEI" class="${peguei ? 'ativo' : ''}" aria-pressed="${peguei}">Peguei emprestado</button>
        <button data-direcao="EMPRESTEI" class="${peguei ? '' : 'ativo'}" aria-pressed="${!peguei}">Emprestei / paguei por alguém</button>
      </div>
    </div>
    <div class="edicao">
      <label class="campo">${peguei ? 'Quem emprestou' : 'Quem vai te pagar'}<input class="input input-sm" id="emp-pessoa" list="emp-pessoas" autocomplete="off" placeholder="Nome da pessoa ou banco"></label>
      <datalist id="emp-pessoas">${pessoas.map((p) => `<option value="${escapeHtml(p)}">`).join('')}</datalist>
      <label class="campo">Data<input class="input input-sm" type="date" id="emp-data" value="${hojeISO()}"></label>
      <label class="campo">${peguei ? 'Valor que entrou' : 'Valor emprestado'}<input class="input input-sm num" id="emp-valor" inputmode="decimal" placeholder="0,00"></label>
      <label class="campo">Juros<select class="select select-sm" id="emp-juros-tipo">${Object.entries(JUROS).map(([k, j]) => `<option value="${k}">${j.texto}</option>`).join('')}</select></label>
      <label class="campo" id="emp-juros-campo" hidden><span id="emp-juros-rotulo">Juros</span><input class="input input-sm num" id="emp-juros" inputmode="decimal" placeholder="0"></label>
      <label class="campo edicao-nome">Descrição (opcional)<input class="input input-sm" id="emp-desc" placeholder="${peguei ? 'Ex.: conserto do carro' : 'Ex.: celular comprado no meu cartão'}"></label>
    </div>
    <div class="emp-total" id="emp-total"></div>
    <label class="emp-lancar"><input type="checkbox" id="emp-lancar"> ${peguei ? 'Lançar a entrada do dinheiro agora' : 'Lançar a saída do dinheiro como despesa agora'}
      <span class="dica">${peguei ? 'Deixe desmarcado se ela vai vir no extrato. A entrada não conta como renda.' : 'Deixe desmarcado se o gasto já está na planilha ou vai vir no extrato (ex.: compra no seu cartão).'}</span></label>
    <div class="edicao" id="emp-lancar-campos" hidden>
      ${peguei ? `<label class="campo">Quem recebeu<select class="select select-sm" id="emp-titular">${opcoes(titulares(), '')}</select></label>` : `<label class="campo">Tipo da despesa<select class="select select-sm" id="emp-tipo">${opcoes(tiposDespesa(), tipoDosPagamentos())}</select></label>`}
      <label class="campo">Forma<select class="select select-sm" id="emp-forma">${opcoes(peguei ? FORMAS_RECEITA : FORMAS, 'PIX')}</select></label>
      <label class="campo">Banco<select class="select select-sm" id="emp-banco">${opcoes(bancos(), bancos()[0])}</select></label>
    </div>
    <div class="edicao-rodape"><span></span><div class="edicao-acoes"><button class="btn btn-sm" id="emp-cancelar">Cancelar</button><button class="btn btn-sm btn-primario" id="emp-salvar">Salvar empréstimo</button></div></div>
  </section>`;
}

function formularioPagamento(e, s) {
  const peguei = e.direcao === DIRECOES.PEGUEI;
  return `<div class="emp-pagar">
    <div class="edicao">
      <label class="campo">Valor ${peguei ? 'pago' : 'recebido'}<input class="input input-sm num" id="pg-valor" inputmode="decimal" value="${s.falta.toFixed(2).replace('.', ',')}"></label>
      <label class="campo">Data<input class="input input-sm" type="date" id="pg-data" value="${hojeISO()}"></label>
      ${peguei ? '' : `<label class="campo">Quem recebeu<select class="select select-sm" id="pg-titular">${opcoes(titulares(), '')}</select></label>`}
      <label class="campo">Forma<select class="select select-sm" id="pg-forma">${opcoes(peguei ? FORMAS : FORMAS_RECEITA, 'PIX')}</select></label>
      <label class="campo">Banco<select class="select select-sm" id="pg-banco">${opcoes(bancos(), bancos()[0])}</select></label>
    </div>
    <div class="edicao-rodape"><span class="edicao-alcance">${peguei ? `Vira a despesa “${escapeHtml(formatarDescricao(nomePagamento(e.pessoa)))}” no mês escolhido.` : `Vira a receita “${escapeHtml(formatarDescricao(nomeRecebimento(e.pessoa)))}” (reembolso, não conta como renda nova).`}</span>
      <div class="edicao-acoes"><button class="btn btn-sm" id="pg-cancelar">Cancelar</button><button class="btn btn-sm btn-primario" id="pg-salvar">Salvar</button></div></div>
  </div>`;
}

// ───────────── Linhas da planilha ─────────────

const statusReceita = () => valoresUsados(ctxDados.receitas, 'status')[0] || 'RECEBIDO';
const categoriaReceita = () => valoresUsados(ctxDados.receitas, 'categoria').find((c) => rotulo(c) !== 'FIXO') || 'VARIÁVEL';

function linhaDespesa({ nome, valor, iso, forma, banco, tipo, id }) {
  const { data, mesRef } = deISO(iso);
  return {
    NOME_DESPESA: formatarDescricao(nome), VENCIMENTO: data, VALOR: arred(valor), CATEGORIA: 'VARIÁVEL', RECORRENCIA: 'EVENTUAL', STATUS: 'PAGO',
    FORMA_DE_PGTO: forma, PARCELAS: '1/1', TIPO: tipo, INSTITUICAO_FINANCEIRA: banco, MES_DE_REFERENCIA: mesRefBR(mesRef),
    ID_IMPORTACAO: `${id}-${Date.now().toString(36)}`, DESCRICAO_ORIGINAL: '', ID_EMPRESTIMO: id,
  };
}

function linhaReceita({ tipo, titular, valor, iso, forma, banco, id }) {
  const { mesRef } = deISO(iso);
  return {
    NOME: titular, TIPO: formatarDescricao(tipo), VALOR: arred(valor), DATA: mesRefBR(mesRef), INSTITUICAO_FINANCEIRA: banco, CATEGORIA: categoriaReceita(),
    STATUS: statusReceita(), FORMA_DE_PGTO: forma, PARCELAS: '1/1', MES_DE_REFERENCIA: mesRefBR(mesRef),
    ID_IMPORTACAO: `${id}-${Date.now().toString(36)}`, DESCRICAO_ORIGINAL: '', ID_EMPRESTIMO: id,
  };
}

// ───────────── Eventos ─────────────

function ligar(raiz, app, itens) {
  ctxDados = app.estado.dados;
  const val = (sel) => $(sel, raiz)?.value ?? '';
  // Grava e mostra na hora (local), sem esperar reler a planilha inteira, que pode levar mais de um minuto;
  // a releitura vem em segundo plano. Se a conexão cair depois de o Google gravar, "conferir" evita um falso erro.
  const salvar = async (botao, fn, ok, { local, conferir } = {}) => {
    if (salvando) return toast('Ainda salvando o anterior… aguarde um instante');
    salvando = true;
    botao.disabled = true;
    const textoBotao = botao.textContent;
    botao.textContent = 'Salvando…';
    const concluir = () => {
      salvando = false;
      local?.(app.estado.dados);
      toast(ok);
      app.renderizar();
      app.recarregar({ silencioso: true });
    };
    try {
      await fn();
      concluir();
    } catch (err) {
      if (conferir) {
        await app.recarregar({ silencioso: true });
        if (conferir(app.estado.dados)) {
          concluir();
          return;
        }
      }
      salvando = false;
      toast(err.message, 'erro', 6000);
      botao.disabled = false;
      botao.textContent = textoBotao;
    }
  };

  $('#emp-novo', raiz)?.addEventListener('click', () => {
    novoAberto = true;
    app.renderizar();
    $('#emp-pessoa', raiz)?.focus();
  });
  // "+ Cadastrar" de cada seção: abre o formulário já em "Peguei" ou "Emprestei" e leva até ele
  for (const b of $$('[data-novo-dir]', raiz)) {
    b.addEventListener('click', () => {
      novoAberto = true;
      direcaoNova = b.dataset.novoDir;
      app.renderizar();
      $('#emp-form-novo', raiz)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      $('#emp-pessoa', raiz)?.focus({ preventScroll: true });
    });
  }
  for (const b of $$('[data-direcao]', raiz)) {
    b.addEventListener('click', () => {
      direcaoNova = b.dataset.direcao;
      app.renderizar();
    });
  }
  $('#emp-cancelar', raiz)?.addEventListener('click', () => {
    novoAberto = false;
    app.renderizar();
  });

  // Formulário novo: juros e prévia do total
  const atualizarTotal = () => {
    const tipo = val('#emp-juros-tipo');
    const campo = $('#emp-juros-campo', raiz);
    if (!campo) return;
    campo.hidden = tipo === 'NENHUM';
    $('#emp-juros-rotulo', raiz).textContent = tipo === 'VALOR' ? 'Juros (R$)' : tipo === 'PERCENTUAL_MES' ? 'Juros (% ao mês)' : 'Juros (%)';
    const valor = parseValor(val('#emp-valor'));
    const juros = parseValor(val('#emp-juros'));
    const peguei = direcaoNova === DIRECOES.PEGUEI;
    $('#emp-total', raiz).innerHTML = !valor
      ? ''
      : tipo === 'PERCENTUAL_MES'
        ? `${peguei ? 'Você vai dever' : 'A pessoa vai dever'} <b>${moeda(valor)}</b>, e o que faltar cresce ${String(juros).replace('.', ',')}% a cada mês.`
        : `Total ${peguei ? 'a pagar' : 'a receber'}: <b>${moeda(totalCombinado(valor, tipo, juros))}</b>`;
  };
  for (const id of ['#emp-juros-tipo', '#emp-valor', '#emp-juros']) $(id, raiz)?.addEventListener('input', atualizarTotal);
  $('#emp-lancar', raiz)?.addEventListener('change', (e) => ($('#emp-lancar-campos', raiz).hidden = !e.target.checked));

  $('#emp-salvar', raiz)?.addEventListener('click', (ev) => {
    const pessoa = formatarDescricao(val('#emp-pessoa'));
    const valor = parseValor(val('#emp-valor'));
    const jurosTipo = val('#emp-juros-tipo');
    const juros = jurosTipo === 'NENHUM' ? 0 : parseValor(val('#emp-juros'));
    const iso = val('#emp-data') || hojeISO();
    if (!pessoa) return toast('Informe a pessoa', 'erro');
    if (!(valor > 0)) return toast('Informe o valor', 'erro');
    const id = novoId();
    const peguei = direcaoNova === DIRECOES.PEGUEI;
    const corpo = {
      emprestimo: { ID: id, DIRECAO: direcaoNova, PESSOA: pessoa, DATA: deISO(iso).data, VALOR: arred(valor), JUROS_TIPO: jurosTipo, JUROS: juros, DESCRICAO: val('#emp-desc').trim(), ENCERRADO: '' },
      descricao: `Empréstimo — ${pessoa}`,
    };
    if ($('#emp-lancar', raiz).checked) {
      const comum = { valor, iso, forma: val('#emp-forma'), banco: val('#emp-banco'), id };
      if (peguei) {
        if (!val('#emp-titular')) return toast('Escolha quem recebeu o dinheiro', 'erro');
        corpo.receitas = [linhaReceita({ ...comum, tipo: nomeEntrada(pessoa), titular: val('#emp-titular') })];
      } else {
        corpo.despesas = [linhaDespesa({ ...comum, nome: `Empréstimo para ${pessoa}`, tipo: val('#emp-tipo') || tipoDosPagamentos() })];
      }
    }
    salvar(ev.currentTarget, () => enviar('emprestimo', corpo), 'Empréstimo salvo', {
      local: (dados) => {
        novoAberto = false;
        if (!dados.emprestimos.some((x) => x.id === id)) dados.emprestimos.push(normalizarEmprestimo(corpo.emprestimo));
        for (const d of corpo.despesas || []) dados.despesas.push(normalizarDespesa(d));
        for (const r of corpo.receitas || []) (ehEntradaDeEmprestimo(normalizarReceita(r)) ? dados.entradasEmprestimo : dados.receitas).push(normalizarReceita(r));
      },
      conferir: (dados) => dados.emprestimos.some((x) => x.id === id),
    });
  });

  // Cartões
  for (const b of $$('[data-pagar]', raiz)) {
    b.addEventListener('click', () => {
      pagandoId = b.dataset.pagar;
      app.renderizar();
      $('#pg-valor', raiz)?.select();
    });
  }
  $('#pg-cancelar', raiz)?.addEventListener('click', () => {
    pagandoId = null;
    app.renderizar();
  });
  $('#pg-salvar', raiz)?.addEventListener('click', (ev) => {
    const item = itens.find((x) => x.e.id === pagandoId);
    if (!item) return;
    const { e } = item;
    const valor = parseValor(val('#pg-valor'));
    if (!(valor > 0)) return toast('Informe o valor', 'erro');
    const comum = { valor, iso: val('#pg-data') || hojeISO(), forma: val('#pg-forma'), banco: val('#pg-banco'), id: e.id };
    const peguei = e.direcao === DIRECOES.PEGUEI;
    if (!peguei && !val('#pg-titular')) return toast('Escolha quem recebeu', 'erro');
    const corpo = peguei
      ? { despesas: [linhaDespesa({ ...comum, nome: nomePagamento(e.pessoa), tipo: tipoDosPagamentos() })], descricao: `Pagamento do empréstimo — ${e.pessoa}` }
      : { receitas: [linhaReceita({ ...comum, tipo: nomeRecebimento(e.pessoa), titular: val('#pg-titular') })], descricao: `Recebimento do empréstimo — ${e.pessoa}` };
    const idLinha = (corpo.despesas || corpo.receitas)[0].ID_IMPORTACAO;
    salvar(ev.currentTarget, () => enviar('lancar', corpo), peguei ? 'Pagamento registrado' : 'Recebimento registrado', {
      local: (dados) => {
        pagandoId = null;
        historicoAberto.add(e.id);
        if ([...dados.despesas, ...dados.receitas].some((x) => x.id === idLinha)) return;
        for (const d of corpo.despesas || []) dados.despesas.push(normalizarDespesa(d));
        for (const r of corpo.receitas || []) dados.receitas.push(normalizarReceita(r));
      },
      conferir: (dados) => [...dados.despesas, ...dados.receitas].some((x) => x.id === idLinha),
    });
  });
  for (const b of $$('[data-historico]', raiz)) {
    b.addEventListener('click', () => {
      const id = b.dataset.historico;
      if (historicoAberto.has(id)) historicoAberto.delete(id);
      else historicoAberto.add(id);
      app.renderizar();
    });
  }
  for (const b of $$('[data-encerrar]', raiz)) {
    b.addEventListener('click', (ev) => {
      const item = itens.find((x) => x.e.id === b.dataset.encerrar);
      const encerrar = !item.e.encerrado;
      salvar(ev.currentTarget, () => enviar('alterarEmprestimo', { id: item.e.id, campos: { ENCERRADO: encerrar ? 'SIM' : '' } }), encerrar ? 'Empréstimo encerrado' : 'Empréstimo reaberto', {
        local: (dados) => {
          const e = dados.emprestimos.find((x) => x.id === item.e.id);
          if (e) e.encerrado = encerrar;
        },
      });
    });
  }
  for (const b of $$('[data-excluir]', raiz)) {
    b.addEventListener('click', (ev) => {
      const item = itens.find((x) => x.e.id === b.dataset.excluir);
      if (!confirm(`Excluir o empréstimo de ${item.e.pessoa}? Os pagamentos já lançados continuam na planilha.`)) return;
      salvar(ev.currentTarget, () => enviar('alterarEmprestimo', { id: item.e.id, excluir: true }), 'Empréstimo excluído', {
        local: (dados) => {
          dados.emprestimos = dados.emprestimos.filter((x) => x.id !== item.e.id);
        },
      });
    });
  }
}
