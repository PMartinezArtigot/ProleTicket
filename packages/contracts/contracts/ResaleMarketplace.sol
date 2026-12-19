// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControlDefaultAdminRules} from "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {TicketPassBase} from "./TicketPassBase.sol";
import {ITicketPass} from "./ITicketPass.sol";
import {EventManagerV2} from "./EventManagerV2.sol";

/// @notice One marketplace per verified Ticket721 or Ticket1155 deployment.
/// @dev The operator checks simulated EUR payments off chain. No ETH is accepted.
///      Only this contract should have MARKETPLACE_ROLE on its ticket pass.
contract ResaleMarketplace is AccessControlDefaultAdminRules, EIP712, ReentrancyGuard {
    bytes32 public constant RELAYER_ROLE = keccak256("RELAYER_ROLE");
    bytes32 public constant SETTLER_ROLE = keccak256("SETTLER_ROLE");
    bytes32 private constant LIST_TYPEHASH = keccak256(
        "ListTicket(bytes32 deploymentKey,address ticket,address seller,uint256 tokenId,uint256 priceMinor,uint256 expiresAt,uint256 nonce,uint256 deadline)"
    );
    bytes32 private constant CANCEL_TYPEHASH = keccak256(
        "CancelListing(bytes32 deploymentKey,address ticket,address seller,bytes32 listingId,bytes32 quoteId,uint256 nonce,uint256 deadline)"
    );

    TicketPassBase public immutable ticket;
    EventManagerV2 public immutable manager;
    // Use a fresh random key per deployment, even when Hardhat reuses addresses.
    bytes32 public immutable deploymentKey;

    enum Status { Unknown, Active, Cancelled, Filled, Expired, Invalidated, Suspended }
    struct Listing {
        address seller;
        Status status;
        uint256 tokenId;
        uint256 priceMinor;
        uint256 expiresAt;
    }
    struct ListIntent {
        address seller;
        uint256 tokenId;
        uint256 priceMinor;
        uint256 expiresAt;
        uint256 nonce;
        uint256 deadline;
    }
    struct CancelIntent {
        bytes32 listingId;
        bytes32 quoteId;
        uint256 nonce;
        uint256 deadline;
    }

    mapping(bytes32 => Listing) private _listings;
    mapping(uint256 => bytes32) public latestListingId;
    mapping(uint256 => uint256) public nonces;
    mapping(bytes32 => bool) public usedCancellationQuotes;

    error InvalidDeployment();
    error TicketUnavailable();
    error NotHolder();
    error InvalidPrice();
    error InvalidTime();
    error InvalidNonce();
    error InvalidSignature();
    error AlreadyListed();
    error ListingInactive();
    error InvalidQuote();
    error InvalidOrder();
    error InvalidBuyer();

    event ListingCreated(bytes32 indexed listingId, uint256 indexed tokenId, address indexed seller,
        uint256 priceMinor, uint256 expiresAt, uint256 nonce);
    event ListingCancelled(bytes32 indexed listingId, uint256 indexed tokenId, bytes32 indexed quoteId);
    event ListingFilled(bytes32 indexed listingId, uint256 indexed tokenId, bytes32 indexed orderHash,
        address seller, address buyer, uint256 priceMinor);

    constructor(address administrator, address pass, bytes32 key)
        AccessControlDefaultAdminRules(1 days, administrator)
        EIP712("ProleTicket Resale", "1")
    {
        if (pass.code.length == 0 || key == bytes32(0)) revert InvalidDeployment();
        TicketPassBase boundPass = TicketPassBase(pass);
        EventManagerV2 boundManager = boundPass.eventManager();
        if (address(boundManager).code.length == 0) revert InvalidDeployment();
        ticket = boundPass;
        manager = boundManager;
        deploymentKey = key;
    }

    /// @dev The listing ID is the seller's EIP-712 digest. All tuple fields are static.
    function listingDigest(ListIntent calldata intent) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(
            LIST_TYPEHASH, deploymentKey, address(ticket), intent
        )));
    }

    function cancellationDigest(CancelIntent calldata intent) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(
            CANCEL_TYPEHASH, deploymentKey, address(ticket), _listings[intent.listingId].seller, intent
        )));
    }

    /// @notice Expiry and event cancellation take effect without a cleanup transaction.
    function getListing(bytes32 id) public view returns (Listing memory item) {
        item = _listings[id];
        if (item.status != Status.Active) return item;
        if (block.timestamp >= item.expiresAt) {
            item.status = Status.Expired;
        } else if (latestListingId[item.tokenId] != id ||
            ticket.ticketState(item.tokenId) != ITicketPass.State.Issued ||
            ticket.holderOfTicket(item.tokenId) != item.seller) {
            item.status = Status.Invalidated;
        } else {
            ITicketPass.Ticket memory info = ticket.ticketInfo(item.tokenId);
            if (!manager.isResaleOpen(info.eventId) || item.priceMinor > info.maxResalePriceMinor) {
                item.status = Status.Invalidated;
            } else if (!ticket.hasRole(ticket.MARKETPLACE_ROLE(), address(this))) {
                item.status = Status.Suspended;
            }
        }
    }

    function registerListing(ListIntent calldata intent, bytes calldata signature)
        external onlyRole(RELAYER_ROLE) nonReentrant returns (bytes32 id)
    {
        uint256 tokenId = intent.tokenId;
        if (ticket.ticketState(tokenId) != ITicketPass.State.Issued ||
            !ticket.hasRole(ticket.MARKETPLACE_ROLE(), address(this))) revert TicketUnavailable();
        if (ticket.holderOfTicket(tokenId) != intent.seller) revert NotHolder();
        ITicketPass.Ticket memory info = ticket.ticketInfo(tokenId);
        if (!manager.isResaleOpen(info.eventId)) revert TicketUnavailable();
        // A zero resale ceiling permits only a zero asking price, as in EventManagerV2.
        if (intent.priceMinor > info.maxResalePriceMinor) revert InvalidPrice();
        if (block.timestamp >= intent.deadline || intent.deadline > intent.expiresAt ||
            intent.expiresAt > manager.getPolicy(info.eventId).config.resaleEndsAt) revert InvalidTime();
        if (intent.nonce != nonces[tokenId]) revert InvalidNonce();
        if (getListing(latestListingId[tokenId]).status == Status.Active) revert AlreadyListed();

        id = listingDigest(intent);
        if (!SignatureChecker.isValidSignatureNow(intent.seller, id, signature)) revert InvalidSignature();
        ++nonces[tokenId];
        latestListingId[tokenId] = id;
        _listings[id] = Listing(intent.seller, Status.Active, tokenId, intent.priceMinor, intent.expiresAt);
        emit ListingCreated(id, tokenId, intent.seller, intent.priceMinor, intent.expiresAt, intent.nonce);
    }

    /// @dev Relayer submits only after capture of the exact signed mock cancellation quote.
    function cancelListing(CancelIntent calldata intent, bytes calldata signature)
        external onlyRole(RELAYER_ROLE) nonReentrant
    {
        Listing memory item = getListing(intent.listingId);
        if (item.status != Status.Active) revert ListingInactive();
        if (block.timestamp >= intent.deadline || intent.deadline > item.expiresAt) revert InvalidTime();
        if (intent.quoteId == bytes32(0) || usedCancellationQuotes[intent.quoteId]) revert InvalidQuote();
        if (intent.nonce != nonces[item.tokenId]) revert InvalidNonce();
        if (!SignatureChecker.isValidSignatureNow(item.seller, cancellationDigest(intent), signature)) {
            revert InvalidSignature();
        }
        ++nonces[item.tokenId];
        usedCancellationQuotes[intent.quoteId] = true;
        _listings[intent.listingId].status = Status.Cancelled;
        emit ListingCancelled(intent.listingId, item.tokenId, intent.quoteId);
    }

    /// @dev The settler binds buyer, listing and ticket price to a captured mock order.
    ///      TicketPass also checks the order hash, current holder, resale window and ceiling.
    function settleResaleOrder(bytes32 orderHash, bytes32 listingId, address buyer, uint256 expectedPriceMinor)
        external onlyRole(SETTLER_ROLE) nonReentrant
    {
        Listing memory item = getListing(listingId);
        if (item.status != Status.Active) revert ListingInactive();
        if (buyer == address(0) || buyer == item.seller) revert InvalidBuyer();
        if (expectedPriceMinor != item.priceMinor) revert InvalidPrice();
        if (orderHash == bytes32(0) || ticket.isFulfilledOrder(orderHash)) revert InvalidOrder();

        _listings[listingId].status = Status.Filled;
        ++nonces[item.tokenId];
        // A failed safe transfer rolls back both the listing and the ticket's order entry.
        ticket.marketplaceTransfer(orderHash, item.tokenId, item.seller, buyer, item.priceMinor);
        emit ListingFilled(listingId, item.tokenId, orderHash, item.seller, buyer, item.priceMinor);
    }
}
