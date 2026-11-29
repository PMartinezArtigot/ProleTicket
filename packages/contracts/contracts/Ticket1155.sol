// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;
import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {TicketPassBase} from "./TicketPassBase.sol";

contract Ticket1155 is ERC1155, TicketPassBase {
    mapping(uint256 => address) private _holders;
    constructor(address administrator, address manager) ERC1155("") TicketPassBase(administrator, manager) {}
    function supportsInterface(bytes4 id) public view override(ERC1155, TicketPassBase) returns (bool) { return super.supportsInterface(id); }
    function setApprovalForAll(address, bool) public pure override { revert ApprovalDisabled(); }
    function _update(address from, address to, uint256[] memory ids, uint256[] memory values) internal override {
        _consumeMovement();
        if (ids.length != 1 || values.length != 1 || values[0] != 1 || to == address(0) || _holders[ids[0]] != from) revert DirectMovementDisabled();
        super._update(from, to, ids, values);
        _holders[ids[0]] = to; // consistent before receiver callback
    }
    function _holder(uint256 id) internal view override returns (address) { return _holders[id]; }
    function _mintPass(address to, uint256 id) internal override { _mint(to, id, 1, ""); }
    function _movePass(address from, address to, uint256 id) internal override { _safeTransferFrom(from, to, id, 1, ""); }
}
