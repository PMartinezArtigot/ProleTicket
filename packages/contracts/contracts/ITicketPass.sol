// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface ITicketPass {
    enum State { Unknown, Issued, Redeemed, EventCancelled }
    struct Ticket {
        uint256 eventId;
        uint256 categoryId;
        bytes32 seatKey;
        uint256 faceValueMinor;
        uint256 maxResalePriceMinor;
        uint256 benefitsMask;
        uint256 consumedBenefitsMask;
        bool redeemed;
    }
    function fulfilPrimaryOrder(bytes32 orderHash, address recipient, uint256 eventId, uint256 categoryId, bytes32 seatKey) external returns (uint256);
    function marketplaceTransfer(bytes32 orderHash, uint256 tokenId, address expectedHolder, address buyer, uint256 priceMinor) external;
    function markRedeemed(uint256 tokenId, address expectedHolder, bytes32 credentialDigest) external;
    function consumeBenefit(uint256 tokenId, address expectedHolder, uint256 benefitBit) external;
    function holderOfTicket(uint256 tokenId) external view returns (address);
    function ticketState(uint256 tokenId) external view returns (State);
    function ticketInfo(uint256 tokenId) external view returns (Ticket memory);
    function isFulfilledOrder(bytes32 orderHash) external view returns (bool);
}
