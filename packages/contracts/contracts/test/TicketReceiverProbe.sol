// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Test-only recipients. Neither is used by the application.
contract TicketRejectingReceiver {}
contract TicketReceiverProbe {
    address private immutable buyer;
    bool public callbackObserved;
    constructor(address recipient) { buyer = recipient; }
    function _probe(uint256 id, bool multi) private {
        callbackObserved = true;
        bytes memory data = multi
            ? abi.encodeWithSignature("safeTransferFrom(address,address,uint256,uint256,bytes)", address(this), buyer, id, 1, bytes(""))
            : abi.encodeWithSignature("transferFrom(address,address,uint256)", address(this), buyer, id);
        (bool ok,) = msg.sender.call(data);
        require(!ok, "direct callback transfer bypass");
        (ok,) = msg.sender.call(abi.encodeWithSignature("marketplaceTransfer(bytes32,uint256,address,address,uint256)", keccak256("callback"), id, address(this), buyer, 0));
        require(!ok, "reentrant marketplace bypass");
    }
    function onERC721Received(address, address, uint256 id, bytes calldata) external returns (bytes4) {
        _probe(id, false); return this.onERC721Received.selector;
    }
    function onERC1155Received(address, address, uint256 id, uint256, bytes calldata) external returns (bytes4) {
        _probe(id, true); return this.onERC1155Received.selector;
    }
}
