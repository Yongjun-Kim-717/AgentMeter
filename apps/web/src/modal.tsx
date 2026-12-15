import { useEffect,useId,useRef } from 'react';
import type { ReactNode } from 'react';
export function Modal({title,onClose,children}:{title:string;onClose:()=>void;children:ReactNode}){
  const ref=useRef<HTMLDialogElement>(null),label=useId();
  useEffect(()=>{const dialog=ref.current,previous=document.activeElement as HTMLElement|null,overflow=document.body.style.overflow;dialog?.showModal();document.body.style.overflow='hidden';return()=>{dialog?.close();document.body.style.overflow=overflow;previous?.focus();};},[]);
  return <dialog className="detail-modal" ref={ref} aria-labelledby={label} onCancel={e=>{e.preventDefault();e.stopPropagation();onClose();}} onClick={e=>{if(e.target===e.currentTarget)onClose();}}><div className="modal-frame"><header><h2 id={label}>{title}</h2><button className="secondary" autoFocus aria-label="상세 창 닫기" onClick={onClose}>닫기</button></header><div className="modal-content">{children}</div></div></dialog>;
}
