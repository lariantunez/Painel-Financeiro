// Assistente de importação: arquivos -> contas do mês -> revisão -> envio.

import { lerExtrato } from './parsers.js';
import { criarClassificador, propagarDecisao, regrasAPartirDe, paraLinhasPlanilha, FORMAS, FORMAS_RECEITA, CATEGORIAS } from './classifier.js';
import { montarFixas, fixasParaLinhas, serieDe } from './fixas.js';
import { parcelasDaMesmaCompra, nomeDaParcela } from './analise.js';
import { valoresUsados, regraParaLinha } from './model.js';
import { movimentosDe, situacao } from './emprestimos.js';
import { moeda, nomeMes, mesAtual, somarMeses, escapeHtml, parseValor, parseData, dataBR, arred, rotulo, lerParcela, formatarDescricao } from './util.js';
import { backendConfigurado, enviar, config, salvarRegrasLocais } from './api.js';
import { toast, $, $$ } from './ui.js';

const PASSOS = ['Arquivos', 'Contas do mês', 'Revisar', 'Enviar'];
const INSTITUICOES = ['NUBANK', 'BRADESCO', 'ITAÚ', 'PORTO'];

// ───────────── Rascunho: a importação em andamento fica salva no navegador ─────────────
// (recarregar ou fechar a página não perde o que já foi preenchido)
const CHAVE_RASCUNHO = 'pf3_rascunho_importacao';

function restaurarRascunho() {
  try {
    const r = JSON.parse(localStorage.getItem(CHAVE_RASCUNHO));
    if (!r || !(r.arquivos?.length || r.fixas)) return null;
    return { ...r, selecionados: new Set(r.selecionados || []), resultado: null, enviando: false, restaurado: r.salvoEm };
  } catch {
    return null;
  }
}

function salvarRascunho() {
  try {
    if (!importacaoEmAndamento() || imp.resultado) localStorage.removeItem(CHAVE_RASCUNHO);
    else localStorage.setItem(CHAVE_RASCUNHO, JSON.stringify({ ...imp, selecionados: [...imp.selecionados], restaurado: null, salvoEm: Date.now() }));
  } catch {
    /* sem armazenamento disponível: segue sem rascunho */
  }
}

const imp = restaurarRascunho() || novoEstado();

// Aviso do navegador ao sair com importação preenchida e não enviada
window.addEventListener('beforeunload', (e) => {
  if (importacaoEmAndamento() && !imp.resultado) {
    salvarRascunho();
    e.preventDefault();
    e.returnValue = '';
  }
});

function novoEstado() {
  return {
    passo: 0,
    arquivos: [],
    lancamentos: [],
    mesFixas: mesAtual(),
    fixas: null,
    novasFixas: [],
    resultado: null,
    enviando: false,
    tiposExtras: [],
    selecionados: new Set(),
    restaurado: null,
  };
}

export function importacaoEmAndamento() {
  return imp.arquivos.length > 0 || imp.fixas !== null;
}

export function renderImportar(raiz, app) {
  const { dados } = app.estado;
  if (!dados) {
    raiz.innerHTML = '<div class="vazio">Carregando dados da planilha…</div>';
    return;
  }
  // Rascunho restaurado: classifica de novo com a versão atual do painel e a planilha de agora
  // (o que você já editou fica como está; o resto ganha as regras novas, ex.: continuação de parcelas)
  if (imp.restaurado && !imp.reclassificado && imp.arquivos.length) {
    imp.reclassificado = true;
    reclassificar(app, { redesenhar: false });
    imp.selecionados = new Set();
    if (imp.passo >= 2) congelarSecoes();
  }
  const tela = [passoArquivos, passoFixas, passoRevisar, passoEnviar][imp.passo];
  raiz.innerHTML = `
    <div class="cabecalho-pagina"><h1 style="font-size:22px;margin:0">Importar lançamentos</h1>
      ${importacaoEmAndamento() && !imp.resultado ? '<button class="btn btn-sm btn-ghost" id="recomecar">Recomeçar</button>' : ''}</div>
    ${imp.restaurado ? `<div class="aviso info"><div><b>Importação restaurada.</b> Você continua de onde parou (salvo às ${new Date(imp.restaurado).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}). Para começar do zero, clique em “Recomeçar”.</div></div>` : ''}
    ${backendConfigurado() ? '' : '<div class="aviso info"><div><b>Modo sem conexão com a planilha.</b> Você pode importar e classificar normalmente; no final o painel copia as linhas prontas para você colar na planilha. Para gravar automaticamente, <a href="#/config">configure o backend</a>.</div></div>'}
    <nav class="passos">${PASSOS.map((p, i) => `<button class="passo ${i === imp.passo ? 'ativo' : ''} ${i < imp.passo ? 'feito' : ''}" data-passo="${i}" ${i > imp.passo || imp.resultado ? 'disabled' : ''}><span class="n">${i < imp.passo ? '✓' : i + 1}</span>${p}</button>`).join('')}</nav>
    <div id="conteudo-passo"></div>`;
  for (const b of $$('[data-passo]', raiz)) b.addEventListener('click', () => irPara(+b.dataset.passo, app));
  $('#recomecar', raiz)?.addEventListener('click', () => {
    Object.assign(imp, novoEstado());
    app.renderizar();
  });
  tela($('#conteudo-passo', raiz), app);
  salvarRascunho();
}

function irPara(passo, app) {
  if (passo === 1 && !imp.fixas) carregarFixas(app);
  if (passo === 2) congelarSecoes();
  imp.passo = passo;
  app.renderizar();
  window.scrollTo({ top: 0 });
}

// ═════════════════════════ Passo 1 — Arquivos ═════════════════════════

function passoArquivos(el, app) {
  const total = imp.lancamentos.length;
  const meses = [];
  for (let i = -2; i <= 1; i++) meses.push(somarMeses(mesAtual(), i));
  el.innerHTML = `
    <div class="card" style="margin-bottom:12px">
      <label class="dropzone" id="drop">
        <input type="file" id="arquivo" multiple accept=".csv,.ofx,.txt" hidden>
        <div class="grande">Arraste aqui a fatura do cartão e o extrato da conta</div>
        <div class="muted">ou clique para escolher · CSV do Nubank, OFX de qualquer banco ou CSV com data, descrição e valor</div>
      </label>
      ${imp.arquivos.length ? `<div style="margin-top:12px">${imp.arquivos.map(linhaArquivo).join('')}</div>` : ''}
    </div>

    <div class="card">
      <div class="card-titulo"><h2>Contas do mês</h2><span class="sub">Contas mensais: no próximo passo você confirma valor e status de cada uma</span></div>
      <label class="campo" style="max-width:260px">Mês das contas mensais
        <select class="select" id="mes-fixas">${meses.map((m) => `<option value="${m}" ${m === imp.mesFixas ? 'selected' : ''}>${nomeMes(m)}</option>`).join('')}</select>
      </label>
    </div>

    <div class="rodape-acoes">
      <span class="muted">${total ? `${total} lançamento(s) lidos dos arquivos` : 'Sem arquivos? Dá para lançar só as contas do mês.'}</span>
      <button class="btn btn-primario" id="avancar">${total ? 'Continuar' : 'Só contas do mês'} →</button>
    </div>
    ${historicoImportacoes(app)}`;

  const input = $('#arquivo', el);
  const drop = $('#drop', el);
  input.addEventListener('change', () => adicionarArquivos([...input.files], app));
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('arrastando');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('arrastando'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('arrastando');
    adicionarArquivos([...e.dataTransfer.files], app);
  });
  $('#mes-fixas', el).addEventListener('change', (e) => {
    imp.mesFixas = e.target.value;
    imp.fixas = null;
  });
  $('#avancar', el).addEventListener('click', () => {
    const semBanco = imp.arquivos.findIndex((a) => !a.erro && !a.instituicao);
    if (semBanco >= 0) {
      toast(`Escolha de qual ${imp.arquivos[semBanco].origem === 'cartao' ? 'cartão' : 'banco'} é “${imp.arquivos[semBanco].nome}”`, 'erro', 5000);
      $(`[data-arq-inst="${semBanco}"]`, el)?.focus();
      return;
    }
    irPara(1, app);
  });

  for (const s of $$('[data-arq-origem]', el)) {
    s.addEventListener('change', () => {
      imp.arquivos[+s.dataset.arqOrigem].origem = s.value;
      reclassificar(app);
    });
  }
  for (const s of $$('[data-arq-inst]', el)) {
    s.addEventListener('change', () => {
      let banco = s.value;
      if (banco === '__outro') banco = (prompt('Nome do banco ou cartão (ex.: Inter, C6, Santander)') || '').trim().toUpperCase();
      imp.arquivos[+s.dataset.arqInst].instituicao = banco;
      reclassificar(app);
    });
  }
  for (const b of $$('[data-arq-remover]', el)) {
    b.addEventListener('click', () => {
      imp.arquivos.splice(+b.dataset.arqRemover, 1);
      reclassificar(app);
    });
  }
  for (const b of $$('[data-desfazer]', el)) b.addEventListener('click', () => desfazer(b, app));
}

// Cada compra vai para o mês pela própria data. No cartão, o ciclo fecha no dia 7:
// compras do dia 1 ao dia 6 entram na fatura (e no mês) anterior; a partir do dia 7, no mês da compra.
const DIA_FECHAMENTO = 7;
const mesDaCompra = (d, origem) => {
  const mes = `${d.ano}-${String(d.mes).padStart(2, '0')}`;
  return origem === 'cartao' && d.dia < DIA_FECHAMENTO ? somarMeses(mes, -1) : mes;
};
// { mês: quantidade } das movimentações do arquivo
function mesesDoArquivo(a) {
  const meses = new Map();
  for (const t of a.extrato.transacoes) if (t.data) meses.set(mesDaCompra(t.data, a.origem), (meses.get(mesDaCompra(t.data, a.origem)) || 0) + 1);
  return [...meses.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1));
}

let bancosUsados = []; // bancos que já aparecem na planilha (opções da pergunta "Qual cartão?")

function avisosArquivo(a) {
  if (!a.instituicao) {
    return `<div class="aviso-arquivo small" style="grid-column:1/-1">${a.origem === 'cartao' ? 'De qual cartão é esta fatura?' : 'De qual banco é este extrato?'} Escolha ao lado para ler as ${a.extrato.transacoes.length} movimentações${a.detectado ? ` (pelo arquivo, parece ser ${escapeHtml(a.detectado)})` : ''}.</div>`;
  }
  const meses = mesesDoArquivo(a);
  const nomes = meses.map(([m]) => nomeMes(m)).join(' e ');
  const info = meses.length
    ? `<div class="small text-2" style="grid-column:1/-1">Vai para ${meses.length === 1 ? `<b>${nomes}</b>` : meses.map(([m, n]) => `<b>${nomeMes(m)}</b> (${n})`).join(', ')}${a.origem === 'cartao' ? ' · cartão fecha dia 7: compras do dia 1 ao 6 contam no mês anterior' : ' · pela data de cada movimentação'}</div>`
    : '';
  const avisos = [];
  // arquivo igual a outro da lista (adicionado antes desta verificação existir)
  const assinatura = (x) => x.extrato.transacoes.map((t) => t.id).sort().join('|');
  const anterior = imp.arquivos.slice(0, imp.arquivos.indexOf(a)).find((x) => !x.erro && assinatura(x) === assinatura(a));
  if (anterior) avisos.push(`Este arquivo é <b>igual a “${escapeHtml(anterior.nome)}”</b> (mesmo conteúdo). As movimentações não entram em dobro, mas é melhor remover um deles.`);
  // nome do arquivo diz uma coisa e o conteúdo é outra (ex.: "débito" que é a fatura do cartão)
  const nome = rotulo(a.nome);
  if (a.origem === 'cartao' && /DEBITO|EXTRATO|CONTA/.test(nome) && !/CREDITO|FATURA|CARTAO/.test(nome)) {
    avisos.push('O nome do arquivo fala em débito/conta, mas o conteúdo é de <b>fatura do cartão</b>. Confira se baixou o arquivo certo.');
  } else if (a.origem === 'conta' && /CREDITO|FATURA|CARTAO/.test(nome) && !/DEBITO|EXTRATO|CONTA/.test(nome)) {
    avisos.push('O nome do arquivo fala em crédito/fatura, mas o conteúdo é de <b>extrato da conta</b>. Confira se baixou o arquivo certo.');
  }
  if (a.total && a.jaLancados === a.total) {
    avisos.push(`Todas as ${a.total} movimentações deste arquivo já estão na planilha: parece um arquivo que já foi importado${nomes ? ` (é de ${nomes})` : ''}. Confira se baixou o arquivo certo no banco.`);
  }
  return info + avisos.map((t) => `<div class="aviso-arquivo small" style="grid-column:1/-1">⚠ ${t}</div>`).join('');
}

function linhaArquivo(a, i) {
  if (a.erro) {
    return `<div class="arquivo"><div><b>${escapeHtml(a.nome)}</b><div class="small neg">${escapeHtml(a.erro)}</div></div><span></span><span></span><button class="btn btn-sm btn-ghost" data-arq-remover="${i}">Remover</button></div>`;
  }
  const periodo = a.extrato.transacoes.map((t) => dataBR(t.data)).sort((x, y) => (parseData(x).ano * 400 + parseData(x).mes * 32 + parseData(x).dia) - (parseData(y).ano * 400 + parseData(y).mes * 32 + parseData(y).dia));
  return `<div class="arquivo">
    <div><b>${escapeHtml(a.nome)}</b><div class="small muted">${escapeHtml(a.extrato.formato)} · ${a.extrato.transacoes.length} movimentações${periodo.length ? ` · ${periodo[0]} a ${periodo[periodo.length - 1]}` : ''}</div></div>
    <select class="select select-sm" data-arq-origem="${i}" aria-label="Tipo de extrato">
      <option value="cartao" ${a.origem === 'cartao' ? 'selected' : ''}>Fatura do cartão</option>
      <option value="conta" ${a.origem === 'conta' ? 'selected' : ''}>Extrato da conta</option>
    </select>
    <select class="select select-sm ${a.instituicao ? '' : 'falta'}" data-arq-inst="${i}" aria-label="${a.origem === 'cartao' ? 'De qual cartão é esta fatura' : 'De qual banco é este extrato'}">
      <option value="">${a.origem === 'cartao' ? 'Qual cartão?' : 'Qual banco?'}</option>
      ${[...new Set([...INSTITUICOES, ...bancosUsados, a.instituicao].filter(Boolean))].map((n) => `<option value="${escapeHtml(n)}" ${n === a.instituicao ? 'selected' : ''}>${escapeHtml(n)}${n === a.detectado ? ' (parece ser)' : ''}</option>`).join('')}
      <option value="__outro">+ Outro…</option>
    </select>
    <button class="btn btn-sm btn-ghost" data-arq-remover="${i}">Remover</button>
    ${avisosArquivo(a)}
  </div>`;
}

async function adicionarArquivos(arquivos, app) {
  for (const f of arquivos) {
    if (imp.arquivos.some((a) => a.nome === f.name && a.tamanho === f.size)) {
      toast(`“${f.name}” já foi adicionado`);
      continue;
    }
    try {
      const texto = decodificar(await f.arrayBuffer());
      const extrato = lerExtrato(texto, f.name);
      if (!extrato.transacoes.length) throw new Error('Nenhuma movimentação encontrada no arquivo.');
      // mesmo conteúdo de um arquivo já adicionado (ex.: a fatura salva com outro nome): entraria tudo em dobro
      const assinatura = extrato.transacoes.map((t) => t.id).sort().join('|');
      const igual = imp.arquivos.find((a) => !a.erro && a.extrato.transacoes.map((t) => t.id).sort().join('|') === assinatura);
      if (igual) {
        toast(`“${f.name}” tem exatamente o mesmo conteúdo de “${igual.nome}” — não foi adicionado`, 'erro', 9000);
        continue;
      }
      // o banco/cartão é sempre perguntado: a detecção pelo arquivo só aparece como dica ("parece ser")
      imp.arquivos.push({ nome: f.name, tamanho: f.size, extrato, origem: extrato.origem, instituicao: '', detectado: extrato.instituicao || '' });
    } catch (e) {
      imp.arquivos.push({ nome: f.name, tamanho: f.size, erro: e.message });
    }
  }
  reclassificar(app);
}

function decodificar(buffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder('windows-1252').decode(buffer); // OFX de bancos costuma vir em Latin-1
  }
}

// Reclassifica tudo, preservando o que o usuário já editou
function reclassificar(app, { redesenhar = true } = {}) {
  const editados = new Map(imp.lancamentos.filter((l) => l.editado).map((l) => [l.id, l]));
  // entradas de empréstimo ficam fora das receitas do painel, mas contam para reconhecer o que já foi lançado
  const dadosCls = app.estado.dados;
  const cls = criarClassificador({ ...dadosCls, receitas: [...dadosCls.receitas, ...(dadosCls.entradasEmprestimo || [])], titulares: config.titulares });
  imp.lancamentos = [];
  bancosUsados = [...new Set([...(dadosCls.despesas || []), ...(dadosCls.receitas || [])].map((l) => (l.instituicao || '').trim().toUpperCase()).filter(Boolean))];
  for (const a of imp.arquivos) {
    if (a.erro || !a.instituicao) continue; // só lê as movimentações depois de saber de qual cartão/banco é o arquivo
    // sem mês fixo: cada compra vai pelo dia em que foi feita (com o fechamento do cartão no dia 7)
    const extrato = { ...a.extrato, origem: a.origem, instituicao: a.instituicao, mesFatura: null };
    const lista = cls.classificarExtrato(extrato);
    // arquivo que já foi importado inteiro (ex.: baixou de novo a fatura do mês anterior)
    const relevantes = lista.filter((l) => l.jaLancado || l.destino !== 'IGNORAR'); // pagamento da fatura nunca é lançado
    a.jaLancados = relevantes.filter((l) => l.jaLancado).length;
    a.total = relevantes.length;
    for (const l of lista) {
      // a mesma movimentação em dois arquivos (períodos que se sobrepõem): entra uma vez só
      if (imp.lancamentos.some((x) => x.id === l.id)) continue;
      const editado = editados.get(l.id);
      // o que você editou fica; mas se a linha já entrou na planilha nesse meio-tempo, ela é marcada como já lançada
      if (editado) editado.jaLancado = l.jaLancado;
      imp.lancamentos.push(editado || l);
    }
  }
  for (const l of imp.lancamentos) if (l.possivelDuplicado && l.excluir === undefined) l.excluir = true;
  if (redesenhar) app.renderizar();
}

function historicoImportacoes(app) {
  const lista = (app.estado.dados.importacoes || []).slice().reverse();
  if (!lista.length || !backendConfigurado()) return '';
  return `<div class="card" style="margin-top:24px">
    <div class="card-titulo"><h2>Últimas importações</h2><span class="sub">Desfazer remove da planilha todas as linhas daquela importação</span></div>
    <div class="lista">${lista
      .map(
        (i) => `<div class="lista-item"><div class="principal"><div>${escapeHtml(i.data)}</div><div class="small">${i.despesas} despesa(s), ${i.receitas} receita(s) · ${escapeHtml(i.descricao || '')}</div></div>
        <button class="btn btn-sm btn-perigo" data-desfazer="${escapeHtml(i.lote)}">Desfazer</button></div>`
      )
      .join('')}</div></div>`;
}

async function desfazer(botao, app) {
  if (botao.dataset.confirmar !== '1') {
    botao.dataset.confirmar = '1';
    botao.textContent = 'Confirmar?';
    setTimeout(() => {
      botao.dataset.confirmar = '';
      botao.textContent = 'Desfazer';
    }, 4000);
    return;
  }
  botao.disabled = true;
  try {
    const r = await enviar('desfazer', { lote: botao.dataset.desfazer });
    toast(`${r.removidas} linha(s) removida(s) da planilha`);
    await app.recarregar();
  } catch (e) {
    toast(e.message, 'erro', 6000);
    botao.disabled = false;
  }
}

// ═════════════════════════ Passo 2 — Contas do mês ═════════════════════════

function carregarFixas(app) {
  imp.fixas = montarFixas({ ...app.estado.dados, mesAlvo: imp.mesFixas, instituicaoCartao: config.instituicaoCartao });
  imp.novasFixas = [];
}

function passoFixas(el, app) {
  const f = imp.fixas;
  const tipos = listaTipos(app);
  const pend = f.despesas.filter((x) => !x.jaLancado);
  el.innerHTML = `
    <div class="card" style="margin-bottom:12px">
      <div class="card-titulo"><h2>Contas mensais · ${nomeMes(imp.mesFixas)}</h2>
        <span class="sub">${pend.filter((x) => x.incluir).length} para lançar${f.despesas.length - pend.length ? ` · ${f.despesas.length - pend.length} já na planilha` : ''}</span></div>
      <p class="muted small" style="margin:-6px 0 8px">Desmarque o que não existe mais, ajuste o valor deste mês e diga se já pagou. Vencimento e parcela já vêm calculados.</p>
      <div id="lista-fixas">${f.despesas.map((x, i) => linhaFixa(x, i)).join('') || '<div class="vazio">Nenhuma conta mensal encontrada nos últimos meses.</div>'}</div>
      ${imp.novasFixas.map((x, i) => linhaNovaFixa(x, i, tipos)).join('')}
      <button class="btn btn-sm" id="add-fixa" style="margin-top:10px">+ Nova conta mensal</button>
      ${f.viaCartao.length ? `<p class="small muted" style="margin:14px 0 0">Vêm pela fatura do cartão e são reconhecidas na importação: ${f.viaCartao.map(escapeHtml).join(', ')}.</p>` : ''}
    </div>

    ${
      f.receitas.length || f.receitasViaExtrato.length
        ? `<div class="card">
      <div class="card-titulo"><h2>Receitas mensais · ${nomeMes(imp.mesFixas)}</h2><span class="sub">Salários e outras entradas recorrentes</span></div>
      ${f.receitas.map((x, i) => linhaReceitaFixa(x, i)).join('')}
      ${f.receitasViaExtrato.length ? `<p class="small muted" style="margin:${f.receitas.length ? '14px' : '0'} 0 0">${f.receitas.length ? '' : '✓ Nada para lançar à mão. '}Chegam pelo extrato da conta e são reconhecidas na importação: ${f.receitasViaExtrato.map(escapeHtml).join(', ')}.</p>` : ''}
    </div>`
        : ''
    }

    <div class="rodape-acoes">
      <button class="btn" data-ir="0">← Voltar</button>
      <button class="btn btn-primario" data-ir="2">Continuar →</button>
    </div>`;

  for (const b of $$('[data-ir]', el)) {
    b.addEventListener('click', () => {
      const semParcela = [...f.despesas.filter((x) => x.incluir && !x.jaLancado), ...imp.novasFixas.filter((x) => x.nome)].find((x) => precisaParcela(x) && !parcelaValida(x.parcelas));
      if (+b.dataset.ir > 1 && semParcela) {
        toast(`Informe a parcela de “${semParcela.nome}” (ex.: 3/10)`, 'erro', 6000);
        return;
      }
      irPara(+b.dataset.ir, app);
    });
  }
  $('#add-fixa', el).addEventListener('click', () => {
    imp.novasFixas.push({ nome: '', tipo: '', forma: 'BOLETO', instituicao: 'NUBANK', valor: '', vencimento: dataBR({ ano: +imp.mesFixas.slice(0, 4), mes: +imp.mesFixas.slice(5), dia: 10 }), status: 'A PAGAR', parcelas: '1/1', incluir: true });
    app.renderizar();
  });

  // Despesas fixas
  ligarLista(el, '[data-fixa]', (i) => f.despesas[i]);
  ligarLista(el, '[data-rfixa]', (i) => f.receitas[i]);
  ligarLista(el, '[data-nfixa]', (i) => imp.novasFixas[i]);
  for (const b of $$('[data-remover-nova]', el)) {
    b.addEventListener('click', () => {
      imp.novasFixas.splice(+b.dataset.removerNova, 1);
      app.renderizar();
    });
  }
}

// Liga os campos de uma linha (checkbox, inputs, segmentado de status) ao objeto correspondente
function ligarLista(el, seletor, obter) {
  for (const linha of $$(seletor, el)) {
    const item = obter(+linha.dataset[Object.keys(linha.dataset)[0]]);
    for (const campo of $$('[data-campo]', linha)) {
      const evento = campo.type === 'checkbox' ? 'change' : 'input';
      campo.addEventListener(evento, () => {
        const c = campo.dataset.campo;
        item[c] = campo.type === 'checkbox' ? campo.checked : campo.value;
        if (c === 'incluir') linha.classList.toggle('desligada', !campo.checked);
        if (c === 'forma') {
          const parcela = $('[data-campo="parcelas"]', linha);
          if (parcela) parcela.hidden = !precisaParcela(item);
          if (!precisaParcela(item)) item.parcelas = '1/1';
          else if (!parcelaValida(item.parcelas)) item.parcelas = '';
        }
        if (c === 'parcelas') campo.classList.toggle('falta', !parcelaValida(campo.value));
        salvarRascunho();
      });
    }
    for (const b of $$('.seg button', linha)) {
      b.addEventListener('click', () => {
        item.status = b.dataset.status;
        salvarRascunho();
        $$('.seg button', linha).forEach((x) => x.classList.toggle('ativo', x === b));
      });
    }
  }
}

function segStatus(status, rotulos = ['A PAGAR', 'PAGO']) {
  return `<div class="seg" role="group" aria-label="Status">${rotulos.map((s) => `<button type="button" data-status="${s}" class="${rotulo(status) === s ? 'ativo' : ''}">${s === 'PAGO' ? 'Pago' : 'A pagar'}</button>`).join('')}</div>`;
}

// Parcelado: precisa dizer em que parcela está (e dá para corrigir quando parcelas foram antecipadas)
const precisaParcela = (x) => rotulo(x.forma).includes('PARCELADO') || (lerParcela(x.parcelas)?.n || 1) > 1;
const parcelaValida = (texto) => (lerParcela(texto)?.n || 0) > 1; // parcelado em 1x não é parcelado
const campoParcela = (x) => {
  const p = lerParcela(x.parcelas);
  const valor = p && p.n > 1 ? `${p.k}/${p.n}` : '';
  return `<input class="input input-sm num ${valor ? '' : 'falta'}" data-campo="parcelas" placeholder="Parcela (3/10)" value="${valor}" aria-label="Parcela" title="Parcela atual / total. Antecipou parcelas? Corrija aqui." ${precisaParcela(x) ? '' : 'hidden'}>`;
};

function valorCampo(v) {
  return typeof v === 'number' ? v.toFixed(2).replace('.', ',') : escapeHtml(v);
}

function linhaFixa(x, i) {
  const variou = x.valorAnterior !== null && Math.abs(x.valor - x.valorAnterior) > 0.009;
  const info = x.jaLancado
    ? '<span class="badge badge-good">✓ já está na planilha</span>'
    : x.encerrada
      ? '<span class="badge badge-warn">parcelas terminaram?</span>'
      : `último: ${moeda(x.valorAnterior)} em ${nomeMes(x.mesAnterior, false)}`;
  return `<div class="fixa ${x.incluir ? '' : 'desligada'}" data-fixa="${i}">
    <input type="checkbox" data-campo="incluir" ${x.incluir ? 'checked' : ''} ${x.jaLancado ? 'disabled' : ''} aria-label="Incluir ${escapeHtml(x.nome)}">
    <div class="fixa-info"><div>${escapeHtml(x.nome.replace(/\s*-?\s*Parcela\s+\d+\s*\/\s*\d+/i, ''))}</div>
      <div class="small">${escapeHtml(x.tipo)} · ${escapeHtml(x.forma)} · ${escapeHtml(x.instituicao)} · ${info}${variou ? ' · <b>valor mudou</b>' : ''}</div>
      ${precisaParcela(x) && !x.jaLancado ? `<div class="fixa-parcela small">Parcela ${campoParcela(x)}</div>` : x.parcelas !== '1/1' ? `<div class="small muted">Parcela ${escapeHtml(x.parcelas)}</div>` : ''}</div>
    <input class="input input-sm num" data-campo="valor" inputmode="decimal" value="${valorCampo(x.valor)}" aria-label="Valor">
    <input class="input input-sm num" data-campo="vencimento" value="${escapeHtml(x.vencimento)}" aria-label="Vencimento">
    ${segStatus(x.status)}
  </div>`;
}

function linhaNovaFixa(x, i, tipos) {
  return `<div class="fixa" data-nfixa="${i}">
    <button class="btn btn-ghost btn-icone btn-sm" data-remover-nova="${i}" aria-label="Remover">✕</button>
    <div style="display:grid;gap:6px;grid-template-columns:repeat(auto-fill,minmax(140px,1fr))">
      <input class="input input-sm" data-campo="nome" placeholder="Nome da conta" value="${escapeHtml(x.nome)}">
      <select class="select select-sm" data-campo="tipo"><option value="">Tipo…</option>${tipos.map((t) => `<option ${t === x.tipo ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}</select>
      <select class="select select-sm" data-campo="forma">${FORMAS.map((t) => `<option ${t === x.forma ? 'selected' : ''}>${t}</option>`).join('')}</select>
      <select class="select select-sm" data-campo="instituicao">${INSTITUICOES.map((t) => `<option ${t === x.instituicao ? 'selected' : ''}>${t}</option>`).join('')}</select>
      ${campoParcela(x)}
    </div>
    <input class="input input-sm num" data-campo="valor" inputmode="decimal" placeholder="Valor" value="${escapeHtml(x.valor)}">
    <input class="input input-sm num" data-campo="vencimento" value="${escapeHtml(x.vencimento)}" aria-label="Vencimento">
    ${segStatus(x.status)}
  </div>`;
}

function linhaReceitaFixa(x, i) {
  return `<div class="fixa ${x.incluir ? '' : 'desligada'}" data-rfixa="${i}">
    <input type="checkbox" data-campo="incluir" ${x.incluir ? 'checked' : ''} ${x.jaLancado ? 'disabled' : ''} aria-label="Incluir ${escapeHtml(x.tipo)}">
    <div class="fixa-info"><div>${escapeHtml(x.tipo)}</div><div class="small">${escapeHtml(x.titular)} · ${escapeHtml(x.instituicao)} · ${x.jaLancado ? '<span class="badge badge-good">✓ já está na planilha</span>' : `último: ${moeda(x.valorAnterior)}`}</div></div>
    <input class="input input-sm num" data-campo="valor" inputmode="decimal" value="${valorCampo(x.valor)}" aria-label="Valor" ${x.jaLancado ? 'disabled' : ''}>
    <span></span><span></span>
  </div>`;
}

// ═════════════════════════ Passo 3 — Revisar ═════════════════════════

// As seções são definidas ao entrar no passo, para as linhas não "pularem" enquanto você edita
function congelarSecoes() {
  // Conta fixa do checklist paga no mesmo mês do extrato: o lançamento do extrato é a mesma conta
  const doChecklist = (imp.fixas?.despesas || []).filter((f) => f.incluir && !f.jaLancado);
  for (const l of imp.lancamentos) {
    if (l.destino !== 'DESPESA' || l.jaLancado || l.possivelDuplicado || l.mesRef !== imp.mesFixas) continue;
    const f = doChecklist.find((x) => Math.abs(parseValor(x.valor) - l.valor) < 0.01);
    if (f) {
      doChecklist.splice(doChecklist.indexOf(f), 1);
      Object.assign(l, { possivelDuplicado: true, excluir: true, motivo: `Mesma conta mensal “${f.nome}” do passo anterior` });
    }
  }
  for (const l of imp.lancamentos) {
    if (l.jaLancado) l.secao = 'lancado';
    else if (l.possivelDuplicado) l.secao = 'duplicado';
    else if (l.destino === 'IGNORAR' && l.confianca === 'certo') l.secao = 'ignorado';
    else if (l.confianca === 'certo') l.secao = 'auto';
    else l.secao = 'atencao';
  }
}

function listaTipos(app) {
  const usados = valoresUsados(app.estado.dados.despesas.filter((d) => d.mesRef >= somarMeses(mesAtual(), -12)), 'tipo');
  return [...new Set([...usados, ...imp.tiposExtras])].sort((a, b) => a.localeCompare(b, 'pt-BR'));
}

// Você mandou ignorar mas ainda não disse se é só desta vez ou sempre
const precisaDecidirIgnorar = (l) => l.destino === 'IGNORAR' && l.editado && !l.jaLancado && l.ignorarSempre === undefined;

function pendentes() {
  return imp.lancamentos.filter((l) => !l.jaLancado && !l.excluir && ((l.destino === 'DESPESA' && !l.tipo) || (l.destino === 'RECEITA' && (!l.tipo || !l.titular)) || precisaDecidirIgnorar(l)));
}

function passoRevisar(el, app) {
  dadosAtuais = app.estado.dados; // empréstimos em aberto para "Paga qual empréstimo?"
  if (!imp.lancamentos.length) {
    el.innerHTML = `<div class="card"><div class="vazio">Nenhum arquivo importado — siga para enviar as contas do mês.</div></div>
      <div class="rodape-acoes"><button class="btn" data-ir="1">← Voltar</button><button class="btn btn-primario" data-ir="3">Continuar →</button></div>`;
    for (const b of $$('[data-ir]', el)) b.addEventListener('click', () => irPara(+b.dataset.ir, app));
    return;
  }
  const grupos = { atencao: [], auto: [], duplicado: [], ignorado: [], lancado: [] };
  imp.lancamentos.forEach((l, i) => grupos[l.secao].push(i));
  const ctx = { tipos: listaTipos(app), titulares: [...new Set([...Object.values(config.titulares), ...valoresUsados(app.estado.dados.receitas, 'nome')])], tiposReceita: valoresUsados(app.estado.dados.receitas, 'tipo').slice(0, 40) };

  const secao = (id, titulo, sub, aberta) =>
    grupos[id].length
      ? `<details class="secao card" style="margin-bottom:12px" ${aberta ? 'open' : ''}><summary>${titulo} <span class="badge">${grupos[id].length}</span><span class="muted small" style="font-weight:400">${sub}</span></summary>
         ${id === 'atencao' ? barraLote(ctx) : ''}
         <div style="margin-top:8px">${grupos[id].map((i) => linhaRevisao(imp.lancamentos[i], i, ctx)).join('')}</div></details>`
      : '';

  el.innerHTML = `
    <div class="resumo">
      ${miniResumo('Precisam de você', grupos.atencao.length)}
      ${miniResumo('Classificados sozinhos', grupos.auto.length)}
      ${miniResumo('Ignorados', grupos.ignorado.length + grupos.duplicado.length)}
      ${miniResumo('Já estavam na planilha', grupos.lancado.length)}
    </div>
    <datalist id="dl-receitas">${ctx.tiposReceita.map((t) => `<option value="${escapeHtml(t)}">`).join('')}</datalist>
    ${grupos.atencao.length ? '' : '<div class="aviso info"><div>Tudo foi classificado automaticamente. Dê uma olhada se quiser e siga em frente.</div></div>'}
    ${secao('atencao', 'Precisam da sua atenção', ' · lançamentos novos ou com dúvida — o que você decidir vale para os próximos', true)}
    ${secao('duplicado', 'Possíveis duplicados', ' · já existe lançamento com mesma data e valor; marque “Incluir” se não for o caso', true)}
    ${secao('auto', 'Classificados automaticamente', ' · confira se quiser', grupos.atencao.length === 0)}
    ${secao('ignorado', 'Ignorados', ' · pagamento de fatura, caixinha, transferências entre suas contas', false)}
    ${secao('lancado', 'Já estavam na planilha', ' · importados antes, não serão duplicados', false)}
    <div class="rodape-acoes">
      <button class="btn" data-ir="1">← Voltar</button>
      <span class="muted" id="pendencias"></span>
      <button class="btn btn-primario" id="avancar">Continuar →</button>
    </div>`;

  for (const b of $$('[data-ir]', el)) b.addEventListener('click', () => irPara(+b.dataset.ir, app));
  $('#avancar', el).addEventListener('click', () => {
    const p = pendentes();
    if (p.length) {
      toast(`Falta classificar ${p.length} lançamento(s)`, 'erro');
      const alvo = $(`[data-rev="${imp.lancamentos.indexOf(p[0])}"]`, el);
      alvo?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    irPara(3, app);
  });
  atualizarPendencias(el);
  for (const b of el.querySelectorAll('[data-lote-ignorar]')) {
    b.addEventListener('click', () => {
      for (const i of imp.selecionados) {
        Object.assign(imp.lancamentos[i], { destino: 'IGNORAR', ignorarSempre: b.dataset.loteIgnorar === 'sempre' });
        decidir(imp.lancamentos[i]);
      }
      imp.selecionados = new Set();
      salvarRascunho();
      redesenhar(el, app);
    });
  }
  el._ctx = ctx;
  if (!el._ligado) {
    ligarRevisao(el, app);
    el._ligado = true;
  }
}

// Classificação em lote: marque vários lançamentos e aplique o mesmo tipo
function barraLote(ctx) {
  const n = imp.selecionados.size;
  return `<div class="lote">
    <label><input type="checkbox" id="sel-todos" ${n ? 'checked' : ''}> ${n ? `${n} selecionado(s)` : 'Selecionar despesas sem tipo'}</label>
    ${n ? `<select class="select select-sm" id="lote-tipo" aria-label="Tipo para os selecionados"><option value="">Aplicar tipo…</option>${ctx.tipos.map((t) => `<option>${escapeHtml(t)}</option>`).join('')}</select>
    <button class="btn btn-sm" data-lote-ignorar="mes" title="Não lança agora, mas pergunta de novo nos próximos extratos">Ignorar só este mês</button>
    <button class="btn btn-sm" data-lote-ignorar="sempre" title="Vira regra: nos próximos extratos já vem ignorado">Ignorar sempre</button>`: '<span class="muted small">ou marque cada linha para classificar várias de uma vez</span>'}
  </div>`;
}

function miniResumo(rotuloResumo, n) {
  return `<div class="card"><div class="muted small">${rotuloResumo}</div><div class="valor">${n}</div></div>`;
}

function opcoes(lista, atual, vazio) {
  const temAtual = !atual || lista.includes(atual);
  return `${vazio ? `<option value="">${vazio}</option>` : ''}${temAtual ? '' : `<option selected>${escapeHtml(atual)}</option>`}${lista.map((t) => `<option ${t === atual ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}`;
}

// Estorno na fatura do cartão abate o crédito (despesa negativa): se virasse receita, o total do cartão não bateria com a fatura
const estornoDoCartao = (l) => l.origem === 'cartao' && l.tx?.entrada;

function linhaRevisao(l, i, ctx) {
  const ignorado = l.destino === 'IGNORAR' || l.excluir;
  const travado = l.jaLancado;
  const dis = travado ? 'disabled' : '';
  let campos;
  if (l.destino === 'DESPESA') {
    campos = `<select class="select select-sm ${l.tipo ? '' : 'falta'}" data-c="tipo" ${dis} aria-label="Tipo">${opcoes(ctx.tipos, l.tipo, 'Escolha o tipo…')}<option value="__novo">+ Novo tipo…</option></select>
      <select class="select select-sm" data-c="categoria" ${dis} aria-label="Categoria (valor fixo ou variável)">${opcoes(CATEGORIAS, l.categoria)}</select>
      <select class="select select-sm" data-c="recorrencia" ${dis} aria-label="Recorrência"><option value="EVENTUAL" ${l.recorrencia !== 'MENSAL' ? 'selected' : ''}>Eventual</option><option value="MENSAL" ${l.recorrencia === 'MENSAL' ? 'selected' : ''}>Mensal</option></select>`;
  } else if (l.destino === 'RECEITA') {
    // na receita, o "nome no painel" é a descrição (coluna TIPO da aba Receitas)
    campos = `<select class="select select-sm ${l.titular ? '' : 'falta'}" data-c="titular" ${dis} aria-label="Quem recebeu">${opcoes(ctx.titulares, l.titular, 'Quem recebeu…')}</select><span></span><span></span>`;
  } else if (precisaDecidirIgnorar(l) || (l.editado && l.ignorarSempre !== undefined && !travado)) {
    // Ignorado por você: só desta vez (não cria regra) ou sempre (vira regra no Aprendizado)
    const opcao = (valor, texto) => `<label><input type="radio" name="ign-${i}" data-c="ignorarSempre" value="${valor}" ${l.ignorarSempre === (valor === 'sim') ? 'checked' : ''}> ${texto}</label>`;
    campos = `<div class="ignorar-quando ${l.ignorarSempre === undefined ? 'falta' : ''}" style="grid-column:span 3"><span class="small">Ignorar:</span>${opcao('nao', 'só este mês')}${opcao('sim', 'sempre')}</div>`;
  } else {
    campos = '<span class="muted small" style="grid-column:span 3">não vai para a planilha</span>';
  }
  const parcela = l.parcelas && l.parcelas !== '1/1' ? ` · parcela ${l.parcelas}` : '';
  const podePerguntar = !travado && l.destino !== 'IGNORAR' && l.secao === 'atencao';
  return `<div class="revisao-item ${ignorado ? 'ignorado' : ''} ${l.secao === 'atencao' ? 'pendente' : ''}" data-rev="${i}">
    <div class="num small r-data">${l.secao === 'atencao' && !travado ? `<input type="checkbox" data-sel="${i}" ${imp.selecionados.has(i) ? 'checked' : ''} aria-label="Selecionar"> ` : ''}${l.vencimento.slice(0, 5)}<div class="muted">${l.origem === 'cartao' ? 'cartão' : 'conta'}</div></div>
    <div class="desc">
      <div class="no-banco" title="${escapeHtml(l.descricaoOriginal)}"><span class="rot">No banco</span><span class="txt">${escapeHtml(l.descricaoOriginal)}</span></div>
      <label class="nome-painel"><span class="rot">Nome no painel</span>${
        l.destino === 'RECEITA'
          ? `<input class="input input-sm ${l.tipo ? '' : 'falta'}" data-c="tipo" list="dl-receitas" placeholder="Ex.: Salário, Reembolso…" value="${escapeHtml(l.tipo)}" ${dis}>`
          : `<input class="input input-sm" data-c="nome" value="${escapeHtml(l.nome)}" ${travado || l.destino !== 'DESPESA' ? 'disabled' : ''}>`
      }</label>
      <div class="motivo">${escapeHtml(l.forma)}${parcela} · ${escapeHtml(l.motivo)}
        ${podePerguntar ? `· <label><input type="checkbox" data-c="perguntar" ${l.perguntar ? 'checked' : ''}> perguntar sempre</label>` : ''}
        ${l.secao === 'duplicado' ? `· <label><input type="checkbox" data-c="incluir" ${l.excluir ? '' : 'checked'}> Incluir</label>` : ''}</div>
    </div>
    <div class="num ${l.valor < 0 ? 'pos' : ''}" style="text-align:right">${moeda(l.valor)}</div>
    <select class="select select-sm" data-c="destino" ${dis} aria-label="Destino">
      <option value="DESPESA" ${l.destino === 'DESPESA' ? 'selected' : ''}>Despesa</option>
      ${estornoDoCartao(l) && l.destino !== 'RECEITA' ? '' : `<option value="RECEITA" ${l.destino === 'RECEITA' ? 'selected' : ''}>Receita</option>`}
      <option value="IGNORAR" ${l.destino === 'IGNORAR' ? 'selected' : ''}>Ignorar</option>
    </select>
    ${campos}
    ${l.destino === 'DESPESA' && !travado && !l.excluir && l.valor > 0 && !pagaEmprestimo(l) ? `<div class="reembolso-linha">${blocoReembolso(l, i)}</div>` : ''}
    ${l.destino === 'RECEITA' && !travado && !l.excluir ? `<div class="reembolso-linha">${blocoEmprestimoRecebido(l, i)}</div>` : ''}
    ${!travado && !l.excluir && pagaEmprestimo(l) ? `<div class="reembolso-linha">${blocoQualEmprestimo(l, i)}</div>` : ''}
  </div>`;
}

// ───────────── Reembolso futuro: compra dividida com outras pessoas ─────────────
// Ex.: presente comprado junto com outras pessoas, no seu cartão. A despesa entra inteira e, ao enviar,
// cada pessoa vira um "Me devem" na página Empréstimos (valor a receber, ligado a esta compra).
let reembolsoAberto = null; // índice da linha com o formulário aberto

// Valor total da compra: no parcelado, a parcela × o número de parcelas
function totalDaCompra(l) {
  const p = lerParcela(l.parcelas);
  return p && p.n > 1 ? arred(l.valor * p.n) : l.valor;
}

function blocoReembolso(l, i) {
  const lista = l.reembolsos || [];
  const p = lerParcela(l.parcelas);
  const total = totalDaCompra(l);
  const chips = lista
    .map((r, j) => `<span class="chip-reembolso">${escapeHtml(r.pessoa)} vai te pagar <b class="num">${moeda(r.valor)}</b><button type="button" class="btn-x" data-reemb-tirar="${i}" data-reemb-j="${j}" aria-label="Tirar reembolso de ${escapeHtml(r.pessoa)}">×</button></span>`)
    .join('');
  if (reembolsoAberto !== i) {
    return `<div class="reembolso">${chips}<button type="button" class="link-reembolso" data-reemb-abrir="${i}">+ Alguém vai me reembolsar</button></div>`;
  }
  const jaDividido = lista.reduce((s, r) => s + r.valor, 0);
  const pessoas = [...new Set((dadosAtuais?.emprestimos || []).map((e) => e.pessoa).filter(Boolean))];
  return `<div class="reembolso">${chips}
    <div class="reembolso-form">
      <label class="campo">Quem vai te pagar<input class="input input-sm" id="reemb-pessoa" list="reemb-pessoas" autocomplete="off" placeholder="Nome"></label>
      <datalist id="reemb-pessoas">${pessoas.map((n) => `<option value="${escapeHtml(n)}">`).join('')}</datalist>
      <label class="campo">Quanto<input class="input input-sm num" id="reemb-valor" inputmode="decimal" placeholder="0,00"></label>
      <div class="reembolso-acoes"><button type="button" class="btn btn-sm" data-reemb-cancelar>Cancelar</button><button type="button" class="btn btn-sm btn-primario" data-reemb-add="${i}">Adicionar</button></div>
      <div class="small text-2" style="grid-column:1/-1">Compra total: <b class="num">${moeda(total)}</b>${p && p.n > 1 ? ` (${p.n} × ${moeda(l.valor)})` : ''}${jaDividido ? ` · já dividido: ${moeda(jaDividido)}` : ''}. A despesa entra inteira; o valor fica como <b>a receber</b> em Empréstimos → Me devem.</div>
    </div></div>`;
}

// ───────────── Receita que é empréstimo: dinheiro que entrou e vou ter que devolver ─────────────
// A receita entra como "Empréstimo <Pessoa>" (não conta como renda) e, ao enviar, vira um "Eu devo" em Empréstimos.
let emprestimoAberto = null;

function textoJurosCurto(e) {
  if (e.jurosTipo === 'PERCENTUAL') return `${String(e.juros).replace('.', ',')}% de juros`;
  if (e.jurosTipo === 'PERCENTUAL_MES') return `${String(e.juros).replace('.', ',')}% ao mês`;
  if (e.jurosTipo === 'VALOR') return `${moeda(e.juros)} de juros`;
  return 'sem juros';
}

function blocoEmprestimoRecebido(l, i) {
  if (l.emprestimo) {
    return `<div class="reembolso"><span class="chip-reembolso chip-divida">Empréstimo de ${escapeHtml(l.emprestimo.pessoa)} · você vai devolver · ${textoJurosCurto(l.emprestimo)}<button type="button" class="btn-x" data-empr-tirar="${i}" aria-label="Não é empréstimo">×</button></span></div>`;
  }
  if (emprestimoAberto !== i) {
    // reembolso: dinheiro que alguém te devolveu → abate em Empréstimos → Me devem
    const reembolso = pagaEmprestimo(l) ? '' : `<button type="button" class="link-reembolso" data-abater-reemb="${i}">+ É um reembolso (abate de quem me deve)</button>`;
    return `<div class="reembolso">${reembolso}<button type="button" class="link-reembolso" data-empr-abrir="${i}">+ É um empréstimo (vou devolver)</button></div>`;
  }
  const sugerido = (l.descricaoOriginal || '').replace(/^Transfer[êe]ncia recebida( pelo Pix)?\s*-\s*/i, '').split(/\s+-\s+/)[0];
  return `<div class="reembolso"><div class="reembolso-form reembolso-form-emp">
    <label class="campo">Quem emprestou<input class="input input-sm" id="empr-pessoa" value="${escapeHtml(formatarDescricao(sugerido.toLowerCase()))}"></label>
    <label class="campo">Juros<select class="select select-sm" id="empr-juros-tipo"><option value="NENHUM">Sem juros</option><option value="PERCENTUAL">% uma vez</option><option value="PERCENTUAL_MES">% ao mês</option><option value="VALOR">Valor em R$</option></select></label>
    <label class="campo">Quanto de juros<input class="input input-sm num" id="empr-juros" inputmode="decimal" placeholder="0"></label>
    <div class="reembolso-acoes"><button type="button" class="btn btn-sm" data-empr-cancelar>Cancelar</button><button type="button" class="btn btn-sm btn-primario" data-empr-add="${i}">Confirmar</button></div>
    <div class="small text-2" style="grid-column:1/-1">Os ${moeda(Math.abs(l.valor))} entram como “Empréstimo …” (não contam como renda) e a dívida aparece em Empréstimos → Eu devo. Cada pagamento que você registrar lá vira uma despesa do mês e abate do que falta.</div>
  </div></div>`;
}

function ligarEmprestimosRecebidos(el, app) {
  el.addEventListener('click', (e) => {
    const reemb = e.target.closest('[data-abater-reemb]');
    if (reemb && el.contains(reemb)) {
      imp.lancamentos[+reemb.dataset.abaterReemb].abaterReembolso = true;
      salvarRascunho();
      redesenhar(el, app);
      return;
    }
    const alvo = e.target.closest('[data-empr-abrir], [data-empr-cancelar], [data-empr-add], [data-empr-tirar]');
    if (!alvo || !el.contains(alvo)) return;
    if (alvo.dataset.emprAbrir !== undefined) {
      emprestimoAberto = +alvo.dataset.emprAbrir;
      redesenhar(el, app);
      $('#empr-pessoa', el)?.select();
    } else if (alvo.dataset.emprCancelar !== undefined) {
      emprestimoAberto = null;
      redesenhar(el, app);
    } else if (alvo.dataset.emprAdd !== undefined) {
      const l = imp.lancamentos[+alvo.dataset.emprAdd];
      const pessoa = formatarDescricao($('#empr-pessoa', el).value);
      const jurosTipo = $('#empr-juros-tipo', el).value;
      const juros = jurosTipo === 'NENHUM' ? 0 : parseValor($('#empr-juros', el).value);
      if (!pessoa) return toast('Informe quem emprestou', 'erro');
      if (jurosTipo !== 'NENHUM' && !(juros > 0)) return toast('Informe os juros', 'erro');
      l.emprestimo = { pessoa, jurosTipo, juros };
      l.tipo = `Empréstimo ${pessoa}`; // descrição da receita: fica fora da renda
      l.editado = true;
      emprestimoAberto = null;
      salvarRascunho();
      redesenhar(el, app);
    } else {
      const l = imp.lancamentos[+alvo.dataset.emprTirar];
      if (/^Empr[ée]stimo\s/i.test(l.tipo)) l.tipo = '';
      delete l.emprestimo;
      salvarRascunho();
      redesenhar(el, app);
    }
  });
}

// ───────────── Pagamento (ou recebimento) de um empréstimo já existente ─────────────
// Despesa do tipo EMPRÉSTIMO → "Paga qual empréstimo?" (Eu devo); receita "Reembolso…" → "De qual empréstimo?" (Me devem).
// A linha leva o ID do empréstimo escolhido e abate do que falta.
const ehTipoEmprestimo = (t) => /EMPREST|DIVIDA/.test(rotulo(t));
function pagaEmprestimo(l) {
  if (l.emprestimo) return false; // é a própria entrada de um empréstimo
  if (l.destino === 'DESPESA') return ehTipoEmprestimo(l.tipo) || /^PAGAMENTO EMPRESTIMO/.test(rotulo(l.nome)) || Boolean(l.emprestimoId);
  if (l.destino === 'RECEITA') return l.abaterReembolso || /REEMB|DEVOLU/.test(rotulo(l.tipo)) || Boolean(l.emprestimoId);
  return false;
}

// Empréstimos em aberto da direção certa: os da planilha (com quanto falta) + os marcados neste import
function candidatosEmprestimo(l) {
  const dados = dadosAtuais || {};
  const direcao = l.destino === 'DESPESA' ? 'PEGUEI' : 'EMPRESTEI';
  const lista = dados.emprestimos || [];
  const movs = movimentosDe(lista, dados.despesas ? dados : { despesas: [], receitas: [] });
  const daPlanilha = lista
    .filter((e) => e.direcao === direcao && !e.encerrado)
    .map((e) => ({ id: e.id, pessoa: e.pessoa, descricao: e.descricao, falta: situacao(e, movs.get(e.id) || []).falta }))
    .filter((e) => e.falta > 0.005);
  const desteImport = imp.lancamentos
    .filter((x) => !x.excluir && (direcao === 'PEGUEI' ? x.destino === 'RECEITA' && x.emprestimo : x.destino === 'DESPESA' && (x.reembolsos || []).length))
    .flatMap((x) => (direcao === 'PEGUEI' ? [{ id: idEmprestimoRecebido(x), pessoa: x.emprestimo.pessoa, falta: Math.abs(x.valor), novo: true }] : x.reembolsos.map((r, j) => ({ id: `EMP-${x.id}-${j}`.slice(0, 60), pessoa: r.pessoa, descricao: x.nome, falta: r.valor, novo: true }))));
  return [...daPlanilha, ...desteImport];
}

// Sugestão: o único empréstimo em aberto cuja pessoa aparece no nome que você deu (ex.: "Pagamento Empréstimo Priscilla");
// se o nome não resolver, procura no texto do extrato
function sugerirEmprestimo(l, candidatos) {
  const achar = (texto) => candidatos.filter((c) => rotulo(c.pessoa).split(' ').filter((p) => p.length > 2).some((p) => new RegExp(`\\b${p}\\b`).test(texto)));
  for (const texto of [rotulo(`${l.nome || ''} ${l.tipo || ''}`), rotulo(l.descricaoOriginal || '')]) {
    const achados = achar(texto);
    if (achados.length === 1) return achados[0].id;
  }
  return null;
}

function blocoQualEmprestimo(l, i) {
  const candidatos = candidatosEmprestimo(l);
  if (l.emprestimoId === undefined) {
    const sugerido = sugerirEmprestimo(l, candidatos);
    if (sugerido) l.emprestimoId = sugerido;
  }
  const escolhido = candidatos.find((c) => c.id === l.emprestimoId);
  const despesa = l.destino === 'DESPESA';
  const pergunta = despesa ? 'Paga qual empréstimo?' : 'Recebimento de qual empréstimo?';
  if (!candidatos.length) {
    return `<div class="reembolso small text-2">${despesa ? 'Nenhum empréstimo em aberto em “Eu devo”.' : 'Ninguém te deve em “Me devem”.'} Cadastre em <a href="#/emprestimos">Empréstimos</a> para ligar este ${despesa ? 'pagamento' : 'recebimento'}.</div>`;
  }
  const valor = Math.abs(l.valor);
  const depois = escolhido ? Math.max(0, escolhido.falta - valor) : 0;
  return `<div class="reembolso qual-emprestimo">
    <label class="small text-2">${pergunta}
      <select class="select select-sm ${escolhido || l.emprestimoId === '' ? '' : 'falta'}" data-empr-pag="${i}">
        <option value="" ${l.emprestimoId ? '' : 'selected'}>${l.emprestimoId === '' ? 'Nenhum (não abater)' : 'Escolha…'}</option>
        ${candidatos.map((c) => `<option value="${escapeHtml(c.id)}" ${c.id === l.emprestimoId ? 'selected' : ''}>${escapeHtml(c.pessoa)}${c.descricao ? ` · ${escapeHtml(c.descricao)}` : ''} — ${c.novo ? 'novo neste import' : `falta ${moeda(c.falta)}`}</option>`).join('')}
        <option value="__nenhum">Nenhum (não abater)</option>
      </select></label>
    ${escolhido ? `<span class="chip-reembolso ${despesa ? 'chip-divida' : ''}">${despesa ? 'Abate' : 'Recebe'} ${moeda(valor)} · falta ${moeda(escolhido.falta)} → <b class="num">${moeda(depois)}</b>${depois < 0.005 ? ' · quitado' : ''}</span>` : ''}
  </div>`;
}

let dadosAtuais = null;

function ligarReembolsos(el, app) {
  el.addEventListener('click', (e) => {
    const alvo = e.target.closest('[data-reemb-abrir], [data-reemb-cancelar], [data-reemb-add], [data-reemb-tirar]');
    if (!alvo || !el.contains(alvo)) return;
    dadosAtuais = app.estado.dados;
    if (alvo.dataset.reembAbrir !== undefined) {
      reembolsoAberto = +alvo.dataset.reembAbrir;
      redesenhar(el, app);
      $('#reemb-pessoa', el)?.focus();
    } else if (alvo.dataset.reembCancelar !== undefined) {
      reembolsoAberto = null;
      redesenhar(el, app);
    } else if (alvo.dataset.reembAdd !== undefined) {
      const l = imp.lancamentos[+alvo.dataset.reembAdd];
      const pessoa = formatarDescricao($('#reemb-pessoa', el).value);
      const valor = arred(parseValor($('#reemb-valor', el).value));
      if (!pessoa) return toast('Informe quem vai te pagar', 'erro');
      if (!(valor > 0)) return toast('Informe o valor', 'erro');
      l.reembolsos = [...(l.reembolsos || []), { pessoa, valor }];
      reembolsoAberto = null;
      salvarRascunho();
      redesenhar(el, app);
    } else {
      const l = imp.lancamentos[+alvo.dataset.reembTirar];
      l.reembolsos = (l.reembolsos || []).filter((_, j) => j !== +alvo.dataset.reembJ);
      salvarRascunho();
      redesenhar(el, app);
    }
  });
  // Enter no formulário adiciona
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.closest('.reembolso-form')) {
      e.preventDefault();
      $('[data-reemb-add], [data-empr-add]', el)?.click();
    }
  });
}

// Um "Me devem" para cada pessoa de cada compra e um "Eu devo" para cada receita que é empréstimo;
// o ID é fixo para não duplicar se o envio for repetido
const idEmprestimoRecebido = (l) => `EMP-${l.id}`.slice(0, 60);
function reembolsosParaEnviar() {
  const recebidos = imp.lancamentos
    .filter((l) => l.destino === 'RECEITA' && !l.jaLancado && !l.excluir && l.emprestimo)
    .map((l) => ({
      compra: `Entrou ${moeda(Math.abs(l.valor))} em ${l.vencimento}`,
      pessoa: l.emprestimo.pessoa,
      valor: Math.abs(l.valor),
      devo: true,
      emprestimo: {
        ID: idEmprestimoRecebido(l),
        DIRECAO: 'PEGUEI',
        PESSOA: l.emprestimo.pessoa,
        DATA: l.vencimento,
        VALOR: Math.abs(l.valor),
        JUROS_TIPO: l.emprestimo.jurosTipo,
        JUROS: l.emprestimo.juros,
        DESCRICAO: '',
        ENCERRADO: '',
      },
    }));
  return recebidos.concat(imp.lancamentos
    .filter((l) => l.destino === 'DESPESA' && !l.jaLancado && !l.excluir && (l.reembolsos || []).length)
    .flatMap((l) =>
      l.reembolsos.map((r, j) => ({
        compra: l.nome,
        pessoa: r.pessoa,
        valor: r.valor,
        emprestimo: {
          ID: `EMP-${l.id}-${j}`.slice(0, 60),
          DIRECAO: 'EMPRESTEI',
          PESSOA: r.pessoa,
          DATA: l.vencimento,
          VALOR: r.valor,
          JUROS_TIPO: 'NENHUM',
          JUROS: 0,
          DESCRICAO: formatarDescricao(l.nome.replace(/\s*-?\s*Parcela\s+\d+\s*\/\s*\d+/i, '')),
          ENCERRADO: '',
        },
      }))
    ));
}

function ligarRevisao(el, app) {
  ligarReembolsos(el, app);
  ligarEmprestimosRecebidos(el, app);
  el.addEventListener('change', (e) => {
    const ctx = el._ctx;
    if (e.target.dataset.emprPag !== undefined) {
      const l = imp.lancamentos[+e.target.dataset.emprPag];
      l.emprestimoId = e.target.value === '__nenhum' ? '' : e.target.value || undefined;
      salvarRascunho();
      redesenhar(el, app);
      return;
    }
    if (e.target.dataset.sel !== undefined) {
      const i = +e.target.dataset.sel;
      if (e.target.checked) imp.selecionados.add(i);
      else imp.selecionados.delete(i);
      redesenhar(el, app);
      return;
    }
    if (e.target.id === 'sel-todos') {
      imp.selecionados = new Set();
      if (e.target.checked) imp.lancamentos.forEach((l, i) => l.secao === 'atencao' && l.destino === 'DESPESA' && !l.tipo && imp.selecionados.add(i));
      redesenhar(el, app);
      return;
    }
    if (e.target.id === 'lote-tipo' && e.target.value) {
      for (const i of imp.selecionados) {
        const l = imp.lancamentos[i];
        Object.assign(l, { destino: 'DESPESA', tipo: e.target.value });
        decidir(l);
      }
      imp.selecionados = new Set();
      redesenhar(el, app);
      return;
    }
    const campo = e.target.closest('[data-c]');
    const linha = e.target.closest('[data-rev]');
    if (!campo || !linha) return;
    const l = imp.lancamentos[+linha.dataset.rev];
    const c = campo.dataset.c;

    if (c === 'tipo' && campo.value === '__novo') {
      const input = document.createElement('input');
      input.className = 'input input-sm';
      input.placeholder = 'Nome do novo tipo';
      campo.replaceWith(input);
      input.focus();
      input.addEventListener('change', () => {
        const novo = input.value.trim().toUpperCase();
        if (novo) {
          imp.tiposExtras.push(novo);
          ctx.tipos.push(novo);
          l.tipo = novo;
          decidir(l);
        }
        redesenhar(el, app);
      });
      return;
    }

    if (c === 'perguntar') l.perguntar = campo.checked;
    else if (c === 'ignorarSempre') l.ignorarSempre = campo.value === 'sim';
    else if (c === 'incluir') l.excluir = !campo.checked;
    else if (c === 'destino') {
      l.destino = campo.value;
      delete l.ignorarSempre; // ao escolher "Ignorar", pergunta de novo: só este mês ou sempre
      if (l.destino === 'RECEITA') {
        l.tipo = l.tipo && !ctx.tipos.includes(l.tipo) ? l.tipo : '';
        l.titular = l.titular || config.titulares[l.instituicao] || '';
        l.forma = FORMAS_RECEITA.includes(l.forma) ? l.forma : 'PIX';
      } else if (l.destino === 'DESPESA') {
        if (!ctx.tipos.includes(l.tipo)) l.tipo = '';
        if (l.forma === 'DEPÓSITO EM CONTA') l.forma = 'PIX';
      }
      l.valor = l.destino === 'DESPESA' && l.tx.entrada && l.origem === 'cartao' ? -l.tx.valor : l.tx.valor;
    } else l[c] = c === 'tipo' && l.destino === 'RECEITA' ? campo.value.trim() : campo.value;

    decidir(l);
    salvarRascunho();
    // Mudanças estruturais redesenham; edição simples só atualiza o contador
    if (['destino', 'tipo', 'categoria', 'recorrencia', 'titular', 'incluir', 'ignorarSempre'].includes(c)) redesenhar(el, app);
    else atualizarPendencias(el);
  });
}

function decidir(l) {
  l.editado = true;
  if (l.secao !== 'atencao' && l.secao !== 'duplicado') l.motivo = 'Ajustado por você';
  propagarDecisao(imp.lancamentos.filter((x) => !x.editado || x === l), l);
}

function redesenhar(el, app) {
  const y = window.scrollY;
  passoRevisar(el, app);
  window.scrollTo({ top: y });
}

function atualizarPendencias(el) {
  const n = pendentes().length;
  const alvo = $('#pendencias', el);
  if (alvo) alvo.textContent = n ? `${n} lançamento(s) para decidir` : '';
}

// ═════════════════════════ Passo 4 — Enviar ═════════════════════════

// Parcela renomeada (ou com tipo trocado) na revisão: as parcelas anteriores da mesma compra acompanham
function renomearParcelasAnteriores(dados) {
  const alteracoes = [];
  for (const l of imp.lancamentos) {
    const ant = l.anteriorParcela;
    if (!ant || !l.editado || l.excluir || l.jaLancado || l.destino !== 'DESPESA') continue;
    for (const x of parcelasDaMesmaCompra(dados.despesas, ant)) {
      const campos = {};
      const nome = nomeDaParcela(l.nome, x);
      if (nome !== x.nome) campos.NOME_DESPESA = nome;
      if (l.tipo && l.tipo !== x.tipo) campos.TIPO = l.tipo;
      if (Object.keys(campos).length) alteracoes.push({ aba: 'despesas', linha: x._linha, nome: x.nome, campos });
    }
  }
  return alteracoes;
}

function montarEnvio(dados) {
  dadosAtuais = dados;
  const lanc = paraLinhasPlanilha(imp.lancamentos);
  // receita que é empréstimo: a linha leva o ID do empréstimo (fica ligada ao "Eu devo")
  for (const l of imp.lancamentos.filter((x) => x.emprestimo && x.destino === 'RECEITA')) {
    const linha = lanc.receitas.find((r) => r.ID_IMPORTACAO === l.id);
    if (linha) linha.ID_EMPRESTIMO = idEmprestimoRecebido(l);
  }
  // pagamento/recebimento de um empréstimo escolhido em "Paga qual empréstimo?": abate do que falta
  for (const l of imp.lancamentos.filter((x) => x.emprestimoId && pagaEmprestimo(x))) {
    const linha = (l.destino === 'DESPESA' ? lanc.despesas : lanc.receitas).find((r) => r.ID_IMPORTACAO === l.id);
    if (linha) linha.ID_EMPRESTIMO = l.emprestimoId;
  }
  const fixas = imp.fixas ? fixasParaLinhas({ ...imp.fixas, despesas: [...imp.fixas.despesas, ...imp.novasFixas.filter((n) => n.nome).map((n) => ({ ...n, serie: serieDe(n.nome) }))] }, imp.mesFixas) : { despesas: [], receitas: [] };
  const regras = regrasAPartirDe(imp.lancamentos);
  // Contas já lançadas como "A PAGAR" que apareceram pagas no extrato
  const pagasNoExtrato = imp.lancamentos
    .filter((l) => l.possivelDuplicado && l.excluir && l.duplicadoDe && rotulo(l.duplicadoDe.status) === 'A PAGAR')
    .map((l) => ({ aba: 'despesas', linha: l.duplicadoDe._linha, nome: l.duplicadoDe.nome, campos: { STATUS: 'PAGO' } }));
  // Fixas que já estavam na planilha e tiveram status/valor alterado aqui
  const alteracoes = (imp.fixas?.despesas || [])
    .filter((f) => f.jaLancado && (rotulo(f.status) !== rotulo(f.jaLancado.status) || Math.abs(parseValor(f.valor) - Math.abs(f.jaLancado.valor)) > 0.009))
    .map((f) => ({ aba: 'despesas', linha: f.jaLancado._linha, nome: f.jaLancado.nome, campos: { STATUS: f.status, VALOR: arred(parseValor(f.valor)) } }));
  return {
    despesas: [...fixas.despesas, ...lanc.despesas],
    receitas: [...fixas.receitas, ...lanc.receitas],
    regras,
    alteracoes: [...alteracoes, ...pagasNoExtrato.filter((p) => !alteracoes.some((a) => a.linha === p.linha)), ...renomearParcelasAnteriores(dados)],
    qtdFixas: fixas.despesas.length + fixas.receitas.length,
    reembolsos: reembolsosParaEnviar(),
    // pagamentos/recebimentos ligados a um empréstimo (só para mostrar no resumo; o vínculo vai na própria linha)
    abatimentos: imp.lancamentos
      .filter((l) => l.emprestimoId && pagaEmprestimo(l) && !l.jaLancado && !l.excluir)
      .map((l) => {
        const c = candidatosEmprestimo(l).find((x) => x.id === l.emprestimoId);
        return c ? { pessoa: c.pessoa, falta: c.falta, novo: c.novo, valor: Math.abs(l.valor), nome: l.destino === 'DESPESA' ? l.nome : l.tipo, despesa: l.destino === 'DESPESA' } : null;
      })
      .filter(Boolean),
  };
}

function passoEnviar(el, app) {
  if (imp.resultado) {
    const r = imp.resultado;
    el.innerHTML = `<div class="card" style="text-align:center;padding:36px 20px">
      <div style="font-size:34px">✓</div>
      <h2 style="margin:6px 0">${r.manual ? 'Linhas prontas para colar' : 'Planilha atualizada'}</h2>
      <p class="text-2">${escapeHtml(r.texto)}</p>
      <div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap;margin-top:16px">
        <a class="btn btn-primario" href="#/painel">Ver no painel</a>
        <button class="btn" id="nova">Nova importação</button>
      </div></div>`;
    $('#nova', el).addEventListener('click', () => {
      Object.assign(imp, novoEstado());
      app.renderizar();
    });
    return;
  }

  const env = montarEnvio(app.estado.dados);
  const totD = env.despesas.reduce((s, d) => s + d.VALOR, 0);
  const totR = env.receitas.reduce((s, d) => s + d.VALOR, 0);
  const meses = [...new Set([...env.despesas, ...env.receitas].map((d) => d.MES_DE_REFERENCIA))].sort();
  el.innerHTML = `
    <div class="resumo">
      <div class="card"><div class="muted small">Despesas</div><div class="valor">${env.despesas.length}</div><div class="small text-2 num">${moeda(totD)}</div></div>
      <div class="card"><div class="muted small">Receitas</div><div class="valor">${env.receitas.length}</div><div class="small text-2 num">${moeda(totR)}</div></div>
      <div class="card"><div class="muted small">Contas do mês</div><div class="valor">${env.qtdFixas}</div><div class="small text-2">${env.alteracoes.length ? `+ ${env.alteracoes.length} linha(s) já existente(s) atualizada(s)` : 'novas no mês'}</div></div>
      <div class="card"><div class="muted small">Aprendizados</div><div class="valor">${env.regras.length}</div><div class="small text-2">regras novas ou atualizadas</div></div>
    </div>
    <div class="card">
      <div class="card-titulo"><h2>Prévia</h2><span class="sub">Meses de referência: ${meses.join(', ') || '—'}</span></div>
      <div class="tabela-wrap"><table class="tabela"><thead><tr><th>Data</th><th>Descrição</th><th>Tipo</th><th>Forma</th><th>Status</th><th class="num">Valor</th></tr></thead><tbody>
        ${env.despesas.map((d) => `<tr><td class="tab">${escapeHtml(d.VENCIMENTO)}</td><td>${escapeHtml(d.NOME_DESPESA)}${d.CATEGORIA === 'FIXO' ? ' <span class="badge">fixo</span>' : ''}</td><td>${escapeHtml(d.TIPO)}</td><td class="text-2">${escapeHtml(d.FORMA_DE_PGTO)}</td><td>${escapeHtml(d.STATUS)}</td><td class="num">${moeda(d.VALOR)}</td></tr>`).join('')}
        ${env.receitas.map((r) => `<tr><td class="tab">${escapeHtml(r.DATA)}</td><td>${escapeHtml(r.TIPO)} <span class="badge badge-acc">receita</span></td><td>${escapeHtml(r.NOME)}</td><td class="text-2">${escapeHtml(r.FORMA_DE_PGTO)}</td><td>${escapeHtml(r.STATUS)}</td><td class="num">${moeda(r.VALOR)}</td></tr>`).join('')}
        ${env.despesas.length + env.receitas.length ? '' : '<tr><td colspan="6" class="vazio">Nada novo para lançar.</td></tr>'}
      </tbody></table></div>
    </div>`;
  // "A receber" logo abaixo dos totais, antes da prévia
  el.querySelector('.resumo').insertAdjacentHTML('afterend', `
    ${
      env.reembolsos.length + env.abatimentos.length
        ? `<div class="card" style="margin-bottom:12px">
      <div class="card-titulo"><h2>Empréstimos</h2><span class="sub">vão para a página Empréstimos${env.reembolsos.some((r) => !r.devo) ? ` · a receber ${moeda(env.reembolsos.filter((r) => !r.devo).reduce((s, r) => s + r.valor, 0))}` : ''}${env.reembolsos.some((r) => r.devo) ? ` · você deve ${moeda(env.reembolsos.filter((r) => r.devo).reduce((s, r) => s + r.valor, 0))}` : ''}</span></div>
      <div class="lista">${env.reembolsos.map((r) => `<div class="lista-item"><div class="principal"><div>${r.devo ? `Você deve a ${escapeHtml(r.pessoa)}` : `${escapeHtml(r.pessoa)} vai te pagar`}</div><div class="small">${escapeHtml(r.compra)}${r.devo ? ` · ${textoJurosCurto({ jurosTipo: r.emprestimo.JUROS_TIPO, juros: r.emprestimo.JUROS })}` : ''}</div></div><div class="valor num ${r.devo ? 'neg' : 'pos'}">${moeda(r.valor)}</div></div>`).join('')}
      ${env.abatimentos.map((a) => `<div class="lista-item"><div class="principal"><div>${a.despesa ? 'Pagamento' : 'Recebimento'} do empréstimo de ${escapeHtml(a.pessoa)}</div><div class="small">${escapeHtml(a.nome)} · ${a.novo ? 'empréstimo novo neste import' : `falta ${moeda(a.falta)} → ${moeda(Math.max(0, a.falta - a.valor))}`}</div></div><div class="valor num">${moeda(a.valor)}</div></div>`).join('')}</div>
      ${backendConfigurado() ? '' : '<div class="small neg" style="margin-top:8px">Sem o backend conectado, os valores a receber não são salvos.</div>'}
    </div>`
        : ''
    }`);
  el.insertAdjacentHTML('beforeend', `
    <div class="rodape-acoes">
      <button class="btn" data-ir="2">← Voltar</button>
      ${
        backendConfigurado()
          ? `<button class="btn btn-primario" id="enviar" ${env.despesas.length + env.receitas.length + env.alteracoes.length + env.regras.length + env.reembolsos.length ? '' : 'disabled'}>Enviar para a planilha</button>`
          : `<span style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn" id="copiar-d" ${env.despesas.length ? '' : 'disabled'}>Copiar despesas</button><button class="btn" id="copiar-r" ${env.receitas.length ? '' : 'disabled'}>Copiar receitas</button><button class="btn btn-primario" id="concluir-manual">Concluir</button></span>`
      }
    </div>`);

  for (const b of $$('[data-ir]', el)) b.addEventListener('click', () => irPara(+b.dataset.ir, app));
  $('#enviar', el)?.addEventListener('click', (e) => enviarPlanilha(e.target, env, app));
  $('#copiar-d', el)?.addEventListener('click', () => copiar(env.despesas, ['NOME_DESPESA', 'VENCIMENTO', 'VALOR', 'CATEGORIA', 'STATUS', 'FORMA_DE_PGTO', 'PARCELAS', 'TIPO', 'INSTITUICAO_FINANCEIRA', 'MES_DE_REFERENCIA'], 'despesas'));
  $('#copiar-r', el)?.addEventListener('click', () => copiar(env.receitas, ['NOME', 'TIPO', 'VALOR', 'DATA', 'INSTITUICAO_FINANCEIRA', 'CATEGORIA', 'STATUS', 'FORMA_DE_PGTO', 'PARCELAS', 'MES_DE_REFERENCIA'], 'receitas'));
  $('#concluir-manual', el)?.addEventListener('click', () => {
    salvarRegrasLocais(env.regras);
    imp.resultado = { manual: true, texto: `${env.regras.length} aprendizado(s) guardados neste navegador. Cole as linhas copiadas no fim de cada aba da planilha.` };
    app.renderizar();
  });
}

async function enviarPlanilha(botao, env, app) {
  botao.disabled = true;
  botao.textContent = 'Enviando…';
  try {
    const lote = Date.now().toString(36);
    const descricao = [imp.arquivos.filter((a) => !a.erro).map((a) => a.nome).join(', '), env.qtdFixas ? `fixas ${nomeMes(imp.mesFixas, false)}` : ''].filter(Boolean).join(' · ');
    const r = await enviar('lancar', { lote, descricao, despesas: env.despesas, receitas: env.receitas, regras: env.regras.map(regraParaLinha) });
    let extra = '';
    if (env.alteracoes.length) {
      const s = await enviar('status', { alteracoes: env.alteracoes });
      extra = ` ${s.alteradas} linha(s) já existente(s) atualizada(s) (status pago, nomes de parcelas).`;
      if (s.erros?.length) extra += ` Atenção: ${s.erros.join(' ')}`;
    }
    // valores a receber (compras divididas): um "Me devem" por pessoa; ID fixo, então repetir o envio não duplica
    for (const [n, x] of env.reembolsos.entries()) {
      botao.textContent = `Registrando a receber (${n + 1}/${env.reembolsos.length})…`;
      await enviar('emprestimo', { emprestimo: x.emprestimo });
    }
    if (env.reembolsos.length) extra += ` ${env.reembolsos.length} empréstimo(s) registrados na página Empréstimos.`;
    imp.resultado = {
      texto: `${r.despesas} despesa(s) e ${r.receitas} receita(s) lançadas, ${r.regras} aprendizado(s) salvos.${r.ignoradasDuplicadas ? ` ${r.ignoradasDuplicadas} já existiam e foram ignoradas.` : ''}${extra}`,
    };
    toast('Planilha atualizada');
    app.recarregar();
    app.renderizar();
  } catch (e) {
    toast(e.message, 'erro', 8000);
    botao.disabled = false;
    botao.textContent = 'Tentar de novo';
  }
}

async function copiar(linhas, colunas, nome) {
  const tsv = linhas
    .map((l) => colunas.map((c) => (c === 'VALOR' ? String(l[c]).replace('.', ',') : String(l[c] ?? '').replace(/\t|\n/g, ' '))).join('\t'))
    .join('\n');
  try {
    await navigator.clipboard.writeText(tsv);
    toast(`${linhas.length} ${nome} copiadas — cole na primeira linha vazia da aba`);
  } catch {
    toast('Não consegui copiar automaticamente', 'erro');
  }
}
