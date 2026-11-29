// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControlDefaultAdminRules} from "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EventManagerV2} from "./EventManagerV2.sol";
import {ITicketPass} from "./ITicketPass.sol";

/// Shared business rules for two isolated ticket experiments. No payments or signatures here.
abstract contract TicketPassBase is ITicketPass, AccessControlDefaultAdminRules, ReentrancyGuard {
    bytes32 public constant MINTER_ROLE = keccak256("MINTER_ROLE");
    bytes32 public constant MARKETPLACE_ROLE = keccak256("MARKETPLACE_ROLE");
    bytes32 public constant ADMISSION_ROLE = keccak256("ADMISSION_ROLE");
    EventManagerV2 public immutable eventManager;
    uint256 public nextTokenId = 1;
    mapping(uint256 => Ticket) private _tickets;
    mapping(bytes32 => uint256) public fulfilledOrderToken;
    mapping(uint256 => uint256) public issuedForEvent;
    mapping(uint256 => mapping(uint256 => uint256)) public issuedForCategory;
    mapping(uint256 => mapping(bytes32 => uint256)) public seatTicket;
    bool private _movement;

    error InvalidManager(); error InvalidOrder(); error OrderAlreadyFulfilled();
    error InvalidRecipient(); error SaleClosed(); error CapacityExceeded();
    error InvalidSeat(); error SeatAlreadyIssued(); error UnknownTicket();
    error HolderMismatch(); error NotIssued(); error ResaleClosed(); error PriceAboveCap();
    error AdmissionClosed(); error InvalidCredential(); error InvalidBenefit();
    error DirectMovementDisabled(); error ApprovalDisabled();
    event TicketIssued(bytes32 indexed orderHash, uint256 indexed tokenId, uint256 indexed eventId, uint256 categoryId, address recipient, bytes32 seatKey);
    event TicketResold(bytes32 indexed orderHash, uint256 indexed tokenId, address indexed seller, address buyer, uint256 priceMinor);
    event TicketRedeemed(uint256 indexed tokenId, address indexed holder, bytes32 credentialDigest);
    event BenefitConsumed(uint256 indexed tokenId, uint256 indexed benefitBit);

    constructor(address administrator, address manager) AccessControlDefaultAdminRules(1 days, administrator) {
        if (manager.code.length == 0) revert InvalidManager();
        eventManager = EventManagerV2(manager);
        // No operational roles granted by construction; configure trusted services later.
    }
    function supportsInterface(bytes4 id) public view virtual override returns (bool) {
        return id == type(ITicketPass).interfaceId || super.supportsInterface(id);
    }
    function _consumeMovement() internal {
        if (!_movement) revert DirectMovementDisabled();
        _movement = false; // consumed BEFORE receiver callbacks
    }
    function _mintPass(address to, uint256 id) internal virtual;
    function _movePass(address from, address to, uint256 id) internal virtual;
    function _holder(uint256 id) internal view virtual returns (address);
    function _ticket(uint256 id) private view returns (Ticket storage t) {
        t = _tickets[id]; if (t.eventId == 0) revert UnknownTicket();
    }
    function _newOrder(bytes32 orderHash) private view {
        if (orderHash == bytes32(0)) revert InvalidOrder();
        if (fulfilledOrderToken[orderHash] != 0) revert OrderAlreadyFulfilled();
    }
    function isFulfilledOrder(bytes32 orderHash) external view override returns (bool) { return fulfilledOrderToken[orderHash] != 0; }
    function holderOfTicket(uint256 id) public view override returns (address) { _ticket(id); return _holder(id); }
    function ticketInfo(uint256 id) external view override returns (Ticket memory) { return _ticket(id); }
    function ticketState(uint256 id) public view override returns (State) {
        Ticket storage t = _tickets[id];
        if (t.eventId == 0) return State.Unknown;
        if (t.redeemed) return State.Redeemed;
        if (eventManager.isEventCancelled(t.eventId)) return State.EventCancelled;
        return State.Issued; // time eligibility is checked separately
    }
    function fulfilPrimaryOrder(bytes32 orderHash, address recipient, uint256 eventId, uint256 categoryId, bytes32 seatKey)
        external override onlyRole(MINTER_ROLE) nonReentrant returns (uint256 id) {
        _newOrder(orderHash);
        if (recipient == address(0)) revert InvalidRecipient();
        if (!eventManager.eventExists(eventId) || !eventManager.isPrimarySaleOpen(eventId)) revert SaleClosed();
        EventManagerV2.TicketCategory memory c = eventManager.getCategory(eventId, categoryId);
        if (!eventManager.isValidSeat(eventId, categoryId, seatKey)) revert InvalidSeat();
        if (c.assignedSeating && seatTicket[eventId][seatKey] != 0) revert SeatAlreadyIssued();
        if (issuedForCategory[eventId][categoryId] >= c.maxSupply || issuedForEvent[eventId] >= eventManager.getPolicy(eventId).config.maxSupply) revert CapacityExceeded();
        id = nextTokenId++;
        fulfilledOrderToken[orderHash] = id;
        ++issuedForCategory[eventId][categoryId]; ++issuedForEvent[eventId];
        if (c.assignedSeating) seatTicket[eventId][seatKey] = id;
        _tickets[id] = Ticket(eventId, categoryId, seatKey, c.faceValueMinor, c.maxResalePriceMinor, c.benefitsMask, 0, false);
        _movement = true;
        _mintPass(recipient, id);
        assert(!_movement);
        emit TicketIssued(orderHash, id, eventId, categoryId, recipient, seatKey);
    }
    function marketplaceTransfer(bytes32 orderHash, uint256 id, address expectedHolder, address buyer, uint256 priceMinor)
        external override onlyRole(MARKETPLACE_ROLE) nonReentrant {
        _newOrder(orderHash);
        Ticket storage t = _ticket(id);
        if (ticketState(id) != State.Issued) revert NotIssued();
        if (_holder(id) != expectedHolder) revert HolderMismatch();
        if (buyer == address(0) || buyer == expectedHolder) revert InvalidRecipient();
        if (!eventManager.isResaleOpen(t.eventId)) revert ResaleClosed();
        if (priceMinor > t.maxResalePriceMinor) revert PriceAboveCap();
        // Trusted marketplace must enforce seller/buyer consent, listing and payment first.
        fulfilledOrderToken[orderHash] = id;
        _movement = true;
        _movePass(expectedHolder, buyer, id);
        assert(!_movement);
        emit TicketResold(orderHash, id, expectedHolder, buyer, priceMinor);
    }
    function markRedeemed(uint256 id, address expectedHolder, bytes32 credentialDigest)
        external override onlyRole(ADMISSION_ROLE) nonReentrant {
        Ticket storage t = _ticket(id);
        if (ticketState(id) != State.Issued) revert NotIssued();
        if (_holder(id) != expectedHolder) revert HolderMismatch();
        if (!eventManager.isAdmissionOpen(t.eventId)) revert AdmissionClosed();
        if (credentialDigest == bytes32(0)) revert InvalidCredential();
        // AdmissionController will check scanner authorization and signed credentials.
        t.redeemed = true;
        emit TicketRedeemed(id, expectedHolder, credentialDigest);
    }
    function consumeBenefit(uint256 id, address expectedHolder, uint256 bit)
        external override onlyRole(ADMISSION_ROLE) nonReentrant {
        Ticket storage t = _ticket(id);
        if (_holder(id) != expectedHolder) revert HolderMismatch();
        if (!t.redeemed || !eventManager.isAdmissionOpen(t.eventId)) revert AdmissionClosed();
        if (bit == 0 || (bit & (bit - 1)) != 0 || (t.benefitsMask & bit) == 0 || (t.consumedBenefitsMask & bit) != 0) revert InvalidBenefit();
        t.consumedBenefitsMask |= bit;
        emit BenefitConsumed(id, bit);
    }
}
