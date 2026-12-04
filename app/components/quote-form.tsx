'use client';

import { FormEvent, useRef, useState } from 'react';
import { maskBrazilPhone } from '../lib/phone';
import { useQuoteChallenge } from './quote-challenge';

type SubmissionState =
  | { kind: 'idle'; message: '' }
  | { kind: 'sending' | 'success' | 'error'; message: string };

export function QuoteForm() {
  const formRef = useRef<HTMLFormElement>(null);
  const lock = useRef(false);
  const challenge = useQuoteChallenge();
  const [state, setState] = useState<SubmissionState>({ kind: 'idle', message: '' });

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lock.current || !challenge.token) return;
    lock.current = true;
    setState({ kind: 'sending', message: 'Enviando sua solicitação…' });

    const form = new FormData(event.currentTarget);
    const payload = Object.fromEntries(form.entries());

    try {
      const response = await fetch('/api/solicitacoes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, turnstileToken: challenge.token }),
      });
      const result = (await response.json()) as { message?: string };

      if (!response.ok) {
        throw new Error(result.message || 'Não foi possível enviar a solicitação.');
      }

      formRef.current?.reset();
      setState({
        kind: 'success',
        message: result.message || 'Solicitação enviada. Nossa equipe entrará em contato.',
      });
    } catch (error) {
      setState({
        kind: 'error',
        message: error instanceof Error ? error.message : 'Não foi possível enviar a solicitação.',
      });
    } finally {
      challenge.reset();
      lock.current = false;
    }
  }

  return (
    <form ref={formRef} className="quote-form" onSubmit={handleSubmit}>
      <h2>Solicite seu orçamento</h2>
      <p className="triage-entry">Precisa de ajuda para organizar seu pedido? <a href="/atendimento">Iniciar atendimento guiado</a></p>
      <label>
        Nome
        <input name="name" placeholder="Seu nome" minLength={2} maxLength={120} required />
      </label>
      <label>
        Empresa
        <input name="company" placeholder="Nome da empresa" maxLength={160} />
      </label>
      <label>
        WhatsApp
        <input
          name="phone"
          type="tel"
          inputMode="tel"
          autoComplete="tel-national"
          placeholder="(14) 99999-9999"
          minLength={14}
          maxLength={15}
          pattern="\(\d{2}\) \d{4,5}-\d{4}"
          title="Informe o WhatsApp com DDD, por exemplo (14) 99999-9999."
          onInput={(event) => { event.currentTarget.value = maskBrazilPhone(event.currentTarget.value); }}
          required
        />
      </label>
      <label>
        E-mail
        <input name="email" type="email" placeholder="voce@empresa.com.br" maxLength={180} />
      </label>
      <label>
        Como podemos ajudar?
        <textarea
          name="request"
          rows={4}
          placeholder="Descreva o produto, medida ou problema encontrado"
          minLength={10}
          maxLength={3000}
          required
        />
      </label>
      <label className="quote-honeypot" aria-hidden="true">
        Site
        <input name="website" tabIndex={-1} autoComplete="off" />
      </label>
      {challenge.widget}
      <button type="submit" disabled={state.kind === 'sending' || !challenge.token}>
        {state.kind === 'sending' ? 'Enviando…' : 'Enviar solicitação'}
      </button>
      {state.kind !== 'idle' && (
        <p className={`form-feedback ${state.kind}`} role="status" aria-live="polite">
          {state.message}
        </p>
      )}
    </form>
  );
}
