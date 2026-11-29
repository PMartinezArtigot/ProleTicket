// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {TicketPassBase} from "./TicketPassBase.sol";

contract Ticket721 is ERC721, TicketPassBase {
    constructor(address administrator, address manager) ERC721("ProleTicket 721", "PT721") TicketPassBase(administrator, manager) {}
    function supportsInterface(bytes4 id) public view override(ERC721, TicketPassBase) returns (bool) { return super.supportsInterface(id); }
    function approve(address, uint256) public pure override { revert ApprovalDisabled(); }
    function setApprovalForAll(address, bool) public pure override { revert ApprovalDisabled(); }
    function _update(address to, uint256 id, address auth) internal override returns (address) {
        _consumeMovement(); return super._update(to, id, auth);
    }
    function _holder(uint256 id) internal view override returns (address) { return _ownerOf(id); }
    function _mintPass(address to, uint256 id) internal override { _safeMint(to, id); }
    function _movePass(address from, address to, uint256 id) internal override { _safeTransfer(from, to, id, ""); }
}
