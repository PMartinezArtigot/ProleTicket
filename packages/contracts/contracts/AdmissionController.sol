// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ITicketPass} from "./ITicketPass.sol";
import {TicketPassBase} from "./TicketPassBase.sol";
import {EventManagerV2} from "./EventManagerV2.sol";

/// @notice Verifies short-lived, holder-signed credentials from authorized event scanners.
/// @dev Deploy once per ticket-pass generation with a fresh deployment key. The pass
/// must grant ADMISSION_ROLE to this controller, not to individual gate wallets.
/// Scanner authorization remains with EventManagerV2. No personal data or payments.
contract AdmissionController is EIP712, ReentrancyGuard {
    uint256 public constant MAX_CREDENTIAL_LIFETIME = 120 seconds;
    bytes32 private constant CREDENTIAL_TYPEHASH = keccak256(
        "AdmissionCredential(bytes32 deploymentKey,address ticket,uint256 eventId,uint256 tokenId,address holder,address scanner,bytes32 challenge,uint256 benefitBit,uint256 issuedAt,uint256 deadline)"
    );

    TicketPassBase public immutable ticket;
    EventManagerV2 public immutable manager;
    bytes32 public immutable deploymentKey;

    struct Credential {
        uint256 eventId;
        uint256 tokenId;
        address holder;
        address scanner;
        bytes32 challenge;
        // Zero means entry. A single nonzero bit means a post-entry VIP benefit.
        uint256 benefitBit;
        uint256 issuedAt;
        uint256 deadline;
    }

    // One scanner challenge per event and controller. Reusing the same challenge
    // for a different ticket or benefit is also rejected after a successful scan.
    mapping(bytes32 => bool) public usedChallenges;

    error InvalidDeployment();
    error InvalidCredential();
    error WrongEvent();
    error TicketUnavailable();
    error HolderMismatch();
    error AdmissionClosed();
    error UnauthorizedScanner();
    error InvalidTime();
    error ChallengeUsed();
    error InvalidSignature();
    error InvalidBenefit();

    event AdmissionAccepted(
        uint256 indexed eventId,
        uint256 indexed tokenId,
        address indexed scanner,
        address holder,
        uint256 benefitBit,
        bytes32 credentialDigest
    );

    constructor(address pass, bytes32 key) EIP712("ProleTicket Admission", "1") {
        if (pass.code.length == 0 || key == bytes32(0)) revert InvalidDeployment();
        TicketPassBase boundPass = TicketPassBase(pass);
        if (!boundPass.supportsInterface(type(ITicketPass).interfaceId)) revert InvalidDeployment();
        EventManagerV2 boundManager = boundPass.eventManager();
        if (address(boundManager).code.length == 0) revert InvalidDeployment();
        ticket = boundPass;
        manager = boundManager;
        deploymentKey = key;
    }

    /// @notice Reconstruct the EIP-712 digest locally or compare it before signing.
    function credentialDigest(Credential calldata c) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(
            CREDENTIAL_TYPEHASH, deploymentKey, address(ticket),
            c.eventId, c.tokenId, c.holder, c.scanner, c.challenge,
            c.benefitBit, c.issuedAt, c.deadline
        )));
    }

    function challengeKey(uint256 eventId, address scanner, bytes32 challenge) public pure returns (bytes32) {
        return keccak256(abi.encode(eventId, scanner, challenge));
    }

    /// @notice Submit a holder's consent directly from the named event scanner.
    /// @dev The ticket state and challenge update are atomic. A revert never consumes
    /// the challenge. Retries after a confirmed entry must be treated as duplicates.
    function admit(Credential calldata c, bytes calldata signature) external nonReentrant {
        if (c.eventId == 0 || c.tokenId == 0 || c.holder == address(0) ||
            c.scanner == address(0) || c.challenge == bytes32(0)) revert InvalidCredential();
        if (msg.sender != c.scanner) revert UnauthorizedScanner();
        if (!manager.eventExists(c.eventId)) revert WrongEvent();
        if (!manager.isAdmissionOpen(c.eventId)) revert AdmissionClosed();
        if (!manager.isScannerAuthorized(c.eventId, msg.sender)) revert UnauthorizedScanner();

        EventManagerV2.EventConfig memory config = manager.getPolicy(c.eventId).config;
        if (c.issuedAt < config.admissionStartsAt || c.issuedAt > block.timestamp ||
            c.deadline <= block.timestamp || c.deadline > config.admissionEndsAt ||
            c.deadline <= c.issuedAt || c.deadline - c.issuedAt > MAX_CREDENTIAL_LIFETIME) revert InvalidTime();

        ITicketPass.State state = ticket.ticketState(c.tokenId);
        if (state == ITicketPass.State.Unknown || state == ITicketPass.State.EventCancelled) revert TicketUnavailable();
        ITicketPass.Ticket memory info = ticket.ticketInfo(c.tokenId);
        if (info.eventId != c.eventId) revert WrongEvent();
        if (ticket.holderOfTicket(c.tokenId) != c.holder) revert HolderMismatch();

        bytes32 scan = challengeKey(c.eventId, c.scanner, c.challenge);
        if (usedChallenges[scan]) revert ChallengeUsed();
        if (c.benefitBit == 0) {
            if (state != ITicketPass.State.Issued) revert TicketUnavailable();
        } else {
            uint256 bit = c.benefitBit;
            if (state != ITicketPass.State.Redeemed) revert TicketUnavailable();
            if ((bit & (bit - 1)) != 0 || (info.benefitsMask & bit) == 0 ||
                (info.consumedBenefitsMask & bit) != 0) revert InvalidBenefit();
        }

        bytes32 digest = credentialDigest(c);
        if (!SignatureChecker.isValidSignatureNow(c.holder, digest, signature)) revert InvalidSignature();
        usedChallenges[scan] = true;
        if (c.benefitBit == 0) {
            ticket.markRedeemed(c.tokenId, c.holder, digest);
        } else {
            ticket.consumeBenefit(c.tokenId, c.holder, c.benefitBit);
        }
        emit AdmissionAccepted(c.eventId, c.tokenId, c.scanner, c.holder, c.benefitBit, digest);
    }
}
