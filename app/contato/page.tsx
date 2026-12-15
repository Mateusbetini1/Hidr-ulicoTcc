import { PageHero, PublicFooter, PublicHeader } from '../components/public-shell';
import { MARCA_EMAIL_CONTATO } from '../lib/marca';
import { QuoteForm } from '../components/quote-form';

export const metadata = { title: 'Contato' };

export default function ContatoPage(){return <main className="public-site"><PublicHeader/><PageHero eyebrow="Contato" title="Fale com a gente" text="Envie os dados iniciais da sua necessidade. Nossa equipe retornará para complementar as informações técnicas." banner="/images/banners/banner_contato.webp"/><section className="contact-layout"><QuoteForm/><aside className="contact-details"><article className="whatsapp-card"><p>Atendimento imediato</p><strong>Fale diretamente com nossa equipe</strong><a href="https://wa.me/5514991136407" target="_blank" rel="noreferrer">Chamar no WhatsApp</a></article><article><small>Telefone</small><strong>(00) 0000-0000</strong></article><article><small>E-mail</small><strong>{MARCA_EMAIL_CONTATO}</strong></article><article><small>Atendimento</small><strong>Segunda a sexta, horário comercial</strong></article></aside></section><div className="map-placeholder">Área para localização da empresa</div><PublicFooter/></main>}
