import { Link } from 'react-router-dom';
import type { PublicEvent } from './types';
import { date } from './catalogueApi';
export default function EventCard({event:e}:{event:PublicEvent}) {
  return <article className="ptc-card"><div className="ptc-card-banner"><span>{e.variant==='ERC721'?'ERC-721':'ERC-1155'} · Test event</span><strong>{e.title}</strong></div><div className="ptc-card-body"><p className="ptc-eyebrow">{e.venue}</p><h3>{e.title}</h3><p>{date(e.admissionStartsAt)}</p><p>{e.capacity} configured maximum capacity</p><p className="ptc-description">{e.description||'Event details available.'}</p><p className="ptc-muted">{e.saleOpen?'Primary sale window open':'Primary sale window closed or not started'} · Purchasing not enabled</p><Link className="ptc-button" to={`/catalogue/${e.id}`}>Explore event</Link></div></article>;
}
