// Telefones brasileiros: DDD + número (10 dígitos fixo, 11 dígitos celular com 9).
// Aceita o 55 do país no começo e qualquer pontuação na digitação.

export function phoneDigits(value: string) {
  const digits = value.replace(/\D/g, '');
  return digits.startsWith('55') && (digits.length === 12 || digits.length === 13) ? digits.slice(2) : digits;
}

export function isValidBrazilPhone(value: string) {
  const digits = phoneDigits(value);
  if (!/^[1-9][1-9]\d{8,9}$/.test(digits)) return false;
  return digits.length === 10 ? /^[2-8]$/.test(digits[2]) : digits[2] === '9';
}

/** Máscara durante a digitação: (14) 99999-9999 ou (14) 3333-3333. */
export function maskBrazilPhone(value: string) {
  const digits = value.replace(/\D/g, '').slice(0, 11);
  if (digits.length <= 2) return digits.length ? `(${digits}` : '';
  const ddd = digits.slice(0, 2);
  const rest = digits.slice(2);
  const split = digits.length === 11 ? 5 : 4;
  return rest.length > split ? `(${ddd}) ${rest.slice(0, split)}-${rest.slice(split)}` : `(${ddd}) ${rest}`;
}

/** Formato para exibir; se não for um número brasileiro válido, devolve como veio. */
export function formatBrazilPhone(value: string) {
  return isValidBrazilPhone(value) ? maskBrazilPhone(phoneDigits(value)) : value;
}

/** Formato guardado no banco, igual ao usado pelo WhatsApp: +55 e só dígitos. */
export function normalizeBrazilPhone(value: string) {
  return `+55${phoneDigits(value)}`;
}

export function whatsappLink(value: string) {
  return `https://wa.me/55${phoneDigits(value)}`;
}
