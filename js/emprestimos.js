// Empréstimos: dinheiro que peguei (eu devo) e dinheiro que emprestei / gastei por alguém (me devem).
// Cada empréstimo fica na aba "Emprestimos". Os pagamentos são lançamentos comuns ligados a ele:
//  - Peguei: cada pagamento é uma DESPESA do mês ("Pagamento Empréstimo <Pessoa>")
//  - Emprestei: cada recebimento é uma RECEITA "Reembolso <Pessoa>" (abate gasto, não é renda)
// A entrada do dinheiro emprestado ("Empréstimo <Pessoa>") não conta como receita.

import { rotulo, somarMeses, mesAtual, parseValor, parseMesRef } from './util.js';

export const DIRECOES = { PEGUEI: 'PEGUEI', EMPRESTEI: 'EMPRESTEI' };
export const JUROS = {
  NENHUM: { texto: 'Sem juros' },
  PERCENTUAL: { texto: '% uma vez' },
  PERCENTUAL_MES: { texto: '% ao mês' },
  VALOR: { texto: 'Valor em R$' },
};

export function normalizarEmprestimo(r) {
  const tipoJuros = rotulo(r.JUROS_TIPO).replace(/\s+/g, '_');
  return {
    _linha: r._linha,
    id: String(r.ID || '').trim(),
    direcao: rotulo(r.DIRECAO) === DIRECOES.EMPRESTEI ? DIRECOES.EMPRESTEI : DIRECOES.PEGUEI,
    pessoa: String(r.PESSOA || '').trim(),
    data: String(r.DATA || '').trim(),
    mesRef: parseMesRef(r.DATA),
    valor: parseValor(r.VALOR),
    jurosTipo: JUROS[tipoJuros] ? tipoJuros : 'NENHUM',
    juros: parseValor(r.JUROS),
    descricao: String(r.DESCRICAO || '').trim(),
    encerrado: /^(SIM|TRUE|1|VERDADEIRO)$/i.test(String(r.ENCERRADO || '').trim()),
  };
}

// Receita que é só a entrada de um empréstimo que peguei: não é renda
export const ehEntradaDeEmprestimo = (r) => rotulo(r.tipo).startsWith('EMPRESTIMO');

export const nomePagamento = (pessoa) => `Pagamento Empréstimo ${pessoa}`;
export const nomeRecebimento = (pessoa) => `Reembolso ${pessoa}`;
export const nomeEntrada = (pessoa) => `Empréstimo ${pessoa}`;

// Lançamentos que pagam (ou devolvem) cada empréstimo: pela coluna ID_EMPRESTIMO ou, sem ela,
// pelo nome (ex.: Pix classificado no import como "Pagamento Empréstimo João") quando só há um empréstimo daquela pessoa
export function movimentosDe(emprestimos, dados) {
  const porId = new Map(emprestimos.map((e) => [e.id, []]));
  const unicoPorNome = new Map();
  const contagem = new Map();
  for (const e of emprestimos) {
    const chave = `${e.direcao}|${rotulo(e.pessoa)}`;
    contagem.set(chave, (contagem.get(chave) || 0) + 1);
    unicoPorNome.set(chave, e);
  }
  const direcaoDe = new Map(emprestimos.map((e) => [e.id, e.direcao]));
  const ligar = (l, direcao, nome) => {
    // Só abate o que vai no sentido de quitar: no "Eu devo", despesas (o que você paga); no "Me devem",
    // receitas (o que te devolvem). A saída do dinheiro emprestado (despesa) ou a entrada (receita) também
    // levam o ID do empréstimo, mas não são pagamento.
    if (l.emprestimoId && porId.has(l.emprestimoId)) {
      if (direcaoDe.get(l.emprestimoId) === direcao) porId.get(l.emprestimoId).push(l);
      return;
    }
    if (l.emprestimoId) return;
    for (const [chave, e] of unicoPorNome) {
      if (!chave.startsWith(direcao) || contagem.get(chave) !== 1) continue;
      const alvo = rotulo(direcao === DIRECOES.PEGUEI ? nomePagamento(e.pessoa) : nomeRecebimento(e.pessoa));
      if (rotulo(nome) === alvo) return porId.get(e.id).push(l);
    }
  };
  for (const d of dados.despesas) ligar(d, DIRECOES.PEGUEI, d.nome);
  for (const r of dados.receitas) ligar(r, DIRECOES.EMPRESTEI, r.tipo);
  return porId;
}

// Quanto já foi pago, quanto de juros correu e quanto falta (até o mês "hoje")
export function situacao(e, movimentos = [], hoje = mesAtual()) {
  const pagamentos = movimentos.map((m) => ({ mes: m.mesRef || hoje, valor: Math.abs(m.valor || 0) })).sort((a, b) => (a.mes < b.mes ? -1 : 1));
  const pago = pagamentos.reduce((s, p) => s + p.valor, 0);
  let juros = 0;
  let falta;
  if (e.jurosTipo === 'PERCENTUAL_MES') {
    // mês a mês: abate o que foi pago no mês e, se ainda falta, o saldo cresce a taxa
    const taxa = e.juros / 100;
    let saldo = e.valor;
    let i = 0;
    const inicio = e.mesRef && e.mesRef <= hoje ? e.mesRef : hoje;
    for (let m = inicio; m <= hoje; m = somarMeses(m, 1)) {
      while (i < pagamentos.length && pagamentos[i].mes <= m) saldo -= pagamentos[i++].valor;
      if (m < hoje && saldo > 0) {
        juros += saldo * taxa;
        saldo += saldo * taxa;
      }
    }
    while (i < pagamentos.length) saldo -= pagamentos[i++].valor;
    falta = saldo;
  } else {
    juros = e.jurosTipo === 'PERCENTUAL' ? (e.valor * e.juros) / 100 : e.jurosTipo === 'VALOR' ? e.juros : 0;
    falta = e.valor + juros - pago;
  }
  const total = e.valor + juros;
  falta = Math.max(0, Math.round(falta * 100) / 100);
  return { total, juros, pago, falta, quitado: falta < 0.01, progresso: total > 0 ? Math.min(1, pago / total) : 1 };
}

// Total previsto no fim (juros únicos ou em valor); no mensal, o total depende de quando for pago
export function totalCombinado(valor, jurosTipo, juros) {
  if (jurosTipo === 'PERCENTUAL') return valor * (1 + juros / 100);
  if (jurosTipo === 'VALOR') return valor + juros;
  return valor;
}
