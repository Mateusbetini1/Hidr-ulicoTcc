'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

const links = [
  { href: '/', label: 'Início' },
  { href: '/quem-somos', label: 'Quem somos' },
  { href: '/produtos', label: 'Produtos' },
  { href: '/aplicacoes', label: 'Aplicações' },
  { href: '/contato', label: 'Contato' },
];

export function PublicMobileMenu() {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const pathname = usePathname();

  function openMenu() {
    dialogRef.current?.showModal();
    setOpen(true);
  }

  function closeMenu() {
    dialogRef.current?.close();
  }

  // Fecha o menu ao trocar de página.
  useEffect(() => {
    closeMenu();
  }, [pathname]);

  // Fecha se a tela crescer para o tamanho de computador.
  useEffect(() => {
    const media = window.matchMedia('(min-width: 801px)');
    const onChange = () => {
      if (media.matches) closeMenu();
    };
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="menu-toggle"
        aria-label="Abrir menu"
        aria-expanded={open}
        aria-controls="menu-celular"
        onClick={openMenu}
      >
        <span aria-hidden="true" />
        <span aria-hidden="true" />
        <span aria-hidden="true" />
      </button>
      <dialog
        ref={dialogRef}
        id="menu-celular"
        className="mobile-menu"
        aria-label="Menu"
        onClose={() => {
          setOpen(false);
          buttonRef.current?.focus();
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) closeMenu();
        }}
      >
        <div className="mobile-menu-panel">
          <div className="mobile-menu-top">
            <strong>Menu</strong>
            <button type="button" className="mobile-menu-close" aria-label="Fechar menu" onClick={closeMenu}>
              <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          <nav aria-label="Navegação do site">
            {links.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                aria-current={pathname === link.href ? 'page' : undefined}
                onClick={closeMenu}
              >
                {link.label}
              </Link>
            ))}
          </nav>
          <Link className="mobile-menu-cta" href="/contato" onClick={closeMenu}>
            Solicitar orçamento
          </Link>
          <a className="mobile-menu-whats" href="https://wa.me/5514991136407" target="_blank" rel="noreferrer">
            Chamar no WhatsApp
          </a>
        </div>
      </dialog>
    </>
  );
}
