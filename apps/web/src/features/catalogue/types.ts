export type Variant = 'ERC721' | 'ERC1155';
export interface PublicEvent { id:string; title:string; venue:string; description:string; variant:Variant; capacity:string; saleStartsAt:string; saleEndsAt:string; admissionStartsAt:string; admissionEndsAt:string; saleOpen:boolean; verifiedBlock:string; purchaseEnabled:false }
export interface Category { id:string; name:string; description:string; capacity:string; faceValueMinor:string; maxResalePriceMinor:string; assignedSeating:boolean; registeredSeats:string; benefits:{key:string;description:string}[] }
export interface Seat { id:string; sectionCode:string; sectionName:string; row:string; seat:string; wheelchairAccessible:boolean; companionSeat:boolean; inventoryStatus:'REGISTERED' }
export interface EventPage { events:PublicEvent[]; nextOffset:number|null }
export interface EventDetail { event:PublicEvent; categories:Category[] }
export interface SeatPage { eventId:string; categoryId:string; seats:Seat[]; nextAfter:string|null; purchaseEnabled:false }
