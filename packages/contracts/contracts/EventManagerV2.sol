// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControlDefaultAdminRules} from "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";

/// @notice Event policy and inventory shared by both ticket-standard variants.
/// @dev Does not mint tickets, reserve seats, process payments or redeem benefits.
contract EventManagerV2 is AccessControlDefaultAdminRules {
    bytes32 public constant ORGANIZER_ROLE = keccak256("ORGANIZER_ROLE");
    uint256 public constant MAX_SEAT_BATCH = 100;
    uint256 public constant PRIORITY_ENTRY = 1 << 0;
    uint256 public constant VIP_LOUNGE = 1 << 1;
    uint256 public constant MERCHANDISE = 1 << 2;
    uint256 public constant MEET_AND_GREET = 1 << 3;
    uint256 public constant PARKING = 1 << 4;
    uint256 public constant BACKSTAGE_ACCESS = 1 << 5;
    uint256 public constant ALL_BENEFITS = (1 << 6) - 1;

    enum EventStatus { Draft, Published, Cancelled, Completed }
    struct EventConfig {
        uint256 maxSupply;
        uint256 saleStartsAt;
        uint256 saleEndsAt;
        uint256 resaleEndsAt;
        uint256 admissionStartsAt;
        uint256 admissionEndsAt;
    }
    struct Policy {
        address organizer;
        EventStatus status;
        EventConfig config;
    }
    struct TicketCategory {
        uint256 maxSupply;
        uint256 faceValueMinor;
        uint256 maxResalePriceMinor;
        bool assignedSeating;
        uint256 benefitsMask;
    }

    uint256 public nextEventId = 1;
    mapping(uint256 => Policy) private _events;
    mapping(uint256 => mapping(address => bool)) private _authorizedScanners;
    mapping(uint256 => uint256) public categoryCount;
    mapping(uint256 => uint256) public configuredSupply;
    // Aggregate number of seats still required by all assigned categories.
    mapping(uint256 => uint256) public missingSeatCount;
    mapping(uint256 => mapping(uint256 => TicketCategory)) private _categories;
    mapping(uint256 => mapping(uint256 => uint256)) public registeredSeatCount;
    // Zero denotes an unregistered seat; category IDs start at one.
    mapping(uint256 => mapping(bytes32 => uint256)) private _seatCategories;

    error EventNotFound(uint256 eventId);
    error CategoryNotFound(uint256 eventId, uint256 categoryId);
    error NotEventOrganizer(uint256 eventId, address caller);
    error InvalidSupply();
    error InvalidFaceValue();
    error InvalidResalePrice();
    error InvalidSchedule();
    error InvalidBenefitsMask();
    error InvalidEventState(uint256 eventId, EventStatus currentStatus);
    error SaleAlreadyClosed(uint256 eventId);
    error AdmissionAlreadyClosed(uint256 eventId);
    error EventNotFinished(uint256 eventId);
    error InvalidScanner();
    error CapacityExceeded();
    error NoCategories();
    error IncompleteSeatInventory(uint256 missingSeats);
    error NotAssignedSeating();
    error InvalidSeatBatch();
    error InvalidSeatKey();
    error DuplicateSeat(bytes32 seatKey);

    event EventCreated(uint256 indexed eventId, address indexed organizer, uint256 maxSupply);
    event EventPublished(uint256 indexed eventId, address indexed organizer);
    event EventCancelled(uint256 indexed eventId, address indexed organizer);
    event EventFinalized(uint256 indexed eventId, address indexed organizer);
    event ScannerAuthorized(uint256 indexed eventId, address indexed scanner, bool approved);
    event CategoryCreated(uint256 indexed eventId, uint256 indexed categoryId,
        uint256 maxSupply, uint256 faceValueMinor, uint256 maxResalePriceMinor,
        bool assignedSeating, uint256 benefitsMask);
    event SeatRegistered(uint256 indexed eventId, uint256 indexed categoryId, bytes32 indexed seatKey);

    constructor(address administrator) AccessControlDefaultAdminRules(1 days, administrator) {}

    modifier existingEvent(uint256 eventId) {
        if (!eventExists(eventId)) revert EventNotFound(eventId);
        _;
    }
    modifier onlyEventOrganizer(uint256 eventId) {
        _checkRole(ORGANIZER_ROLE);
        if (_events[eventId].organizer != msg.sender) revert NotEventOrganizer(eventId, msg.sender);
        _;
    }
    modifier draftEvent(uint256 eventId) {
        EventStatus status = _events[eventId].status;
        if (status != EventStatus.Draft) revert InvalidEventState(eventId, status);
        _;
    }

    function createEvent(EventConfig calldata config) external onlyRole(ORGANIZER_ROLE) returns (uint256 eventId) {
        if (config.maxSupply == 0) revert InvalidSupply();
        if (config.saleStartsAt < block.timestamp || config.saleStartsAt >= config.saleEndsAt ||
            config.saleEndsAt > config.resaleEndsAt || config.resaleEndsAt > config.admissionStartsAt ||
            config.admissionStartsAt >= config.admissionEndsAt) revert InvalidSchedule();
        eventId = nextEventId++;
        _events[eventId] = Policy(msg.sender, EventStatus.Draft, config);
        emit EventCreated(eventId, msg.sender, config.maxSupply);
    }

    function createCategory(uint256 eventId, TicketCategory calldata category)
        external existingEvent(eventId) onlyEventOrganizer(eventId) draftEvent(eventId)
        returns (uint256 categoryId)
    {
        if (block.timestamp >= _events[eventId].config.saleEndsAt) revert SaleAlreadyClosed(eventId);
        if (category.maxSupply == 0) revert InvalidSupply();
        if (category.faceValueMinor == 0) revert InvalidFaceValue();
        if (category.maxResalePriceMinor > category.faceValueMinor) revert InvalidResalePrice();
        if ((category.benefitsMask & ~ALL_BENEFITS) != 0) revert InvalidBenefitsMask();
        if (category.maxSupply > _events[eventId].config.maxSupply - configuredSupply[eventId]) revert CapacityExceeded();
        categoryId = ++categoryCount[eventId];
        _categories[eventId][categoryId] = category;
        configuredSupply[eventId] += category.maxSupply;
        if (category.assignedSeating) missingSeatCount[eventId] += category.maxSupply;
        emit CategoryCreated(eventId, categoryId, category.maxSupply, category.faceValueMinor,
            category.maxResalePriceMinor, category.assignedSeating, category.benefitsMask);
    }

    /// @notice Register valid seat identifiers in bounded batches before publication.
    /// @dev Keys must be generated from stable venue seat IDs, not user data.
    function registerSeats(uint256 eventId, uint256 categoryId, bytes32[] calldata seatKeys)
        external existingEvent(eventId) onlyEventOrganizer(eventId) draftEvent(eventId)
    {
        if (block.timestamp >= _events[eventId].config.saleEndsAt) revert SaleAlreadyClosed(eventId);
        TicketCategory storage category = _category(eventId, categoryId);
        if (!category.assignedSeating) revert NotAssignedSeating();
        uint256 length = seatKeys.length;
        if (length == 0 || length > MAX_SEAT_BATCH) revert InvalidSeatBatch();
        uint256 count = registeredSeatCount[eventId][categoryId];
        if (length > category.maxSupply - count) revert CapacityExceeded();
        for (uint256 i = 0; i < length; ++i) {
            bytes32 key = seatKeys[i];
            if (key == bytes32(0)) revert InvalidSeatKey();
            if (_seatCategories[eventId][key] != 0) revert DuplicateSeat(key);
            _seatCategories[eventId][key] = categoryId;
            emit SeatRegistered(eventId, categoryId, key);
        }
        registeredSeatCount[eventId][categoryId] = count + length;
        missingSeatCount[eventId] -= length;
    }

    function publishEvent(uint256 eventId) external existingEvent(eventId) onlyEventOrganizer(eventId) draftEvent(eventId) {
        if (block.timestamp >= _events[eventId].config.saleEndsAt) revert SaleAlreadyClosed(eventId);
        if (categoryCount[eventId] == 0) revert NoCategories();
        if (missingSeatCount[eventId] != 0) revert IncompleteSeatInventory(missingSeatCount[eventId]);
        _events[eventId].status = EventStatus.Published;
        emit EventPublished(eventId, msg.sender);
    }
    function cancelEvent(uint256 eventId) external existingEvent(eventId) onlyEventOrganizer(eventId) {
        EventStatus status = _events[eventId].status;
        if (status != EventStatus.Draft && status != EventStatus.Published) revert InvalidEventState(eventId, status);
        _events[eventId].status = EventStatus.Cancelled;
        emit EventCancelled(eventId, msg.sender);
    }
    function finalizeEvent(uint256 eventId) external existingEvent(eventId) onlyEventOrganizer(eventId) {
        Policy storage policy = _events[eventId];
        if (policy.status != EventStatus.Published) revert InvalidEventState(eventId, policy.status);
        if (block.timestamp < policy.config.admissionEndsAt) revert EventNotFinished(eventId);
        policy.status = EventStatus.Completed;
        emit EventFinalized(eventId, msg.sender);
    }
    function setScannerRole(uint256 eventId, address scanner, bool approved) external existingEvent(eventId) {
        if (approved || !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)) {
            _checkRole(ORGANIZER_ROLE);
            if (_events[eventId].organizer != msg.sender) revert NotEventOrganizer(eventId, msg.sender);
        }
        if (scanner == address(0)) revert InvalidScanner();
        if (approved) {
            EventStatus status = _events[eventId].status;
            if (status != EventStatus.Draft && status != EventStatus.Published) revert InvalidEventState(eventId, status);
            if (block.timestamp >= _events[eventId].config.admissionEndsAt) revert AdmissionAlreadyClosed(eventId);
        }
        if (_authorizedScanners[eventId][scanner] == approved) return;
        _authorizedScanners[eventId][scanner] = approved;
        emit ScannerAuthorized(eventId, scanner, approved);
    }

    function eventExists(uint256 eventId) public view returns (bool) { return _events[eventId].organizer != address(0); }
    function eventCount() external view returns (uint256) { return nextEventId - 1; }
    function getPolicy(uint256 eventId) external view existingEvent(eventId) returns (Policy memory) { return _events[eventId]; }
    function categoryExists(uint256 eventId, uint256 categoryId) public view returns (bool) {
        return eventExists(eventId) && categoryId != 0 && categoryId <= categoryCount[eventId];
    }
    function _category(uint256 eventId, uint256 categoryId) private view returns (TicketCategory storage category) {
        if (!categoryExists(eventId, categoryId)) revert CategoryNotFound(eventId, categoryId);
        category = _categories[eventId][categoryId];
    }
    function getCategory(uint256 eventId, uint256 categoryId) external view existingEvent(eventId) returns (TicketCategory memory) {
        return _category(eventId, categoryId);
    }
    function seatCategory(uint256 eventId, bytes32 seatKey) external view existingEvent(eventId) returns (uint256) {
        return _seatCategories[eventId][seatKey];
    }
    /// @notice Valid inventory membership, not availability or issuance eligibility.
    function isValidSeat(uint256 eventId, uint256 categoryId, bytes32 seatKey) external view existingEvent(eventId) returns (bool) {
        TicketCategory storage category = _category(eventId, categoryId);
        return category.assignedSeating ? seatKey != bytes32(0) && _seatCategories[eventId][seatKey] == categoryId : seatKey == bytes32(0);
    }
    function isPrimarySaleOpen(uint256 eventId) external view existingEvent(eventId) returns (bool) {
        Policy storage p = _events[eventId];
        return p.status == EventStatus.Published && block.timestamp >= p.config.saleStartsAt && block.timestamp < p.config.saleEndsAt;
    }
    function isResaleOpen(uint256 eventId) external view existingEvent(eventId) returns (bool) {
        Policy storage p = _events[eventId];
        return p.status == EventStatus.Published && block.timestamp >= p.config.saleStartsAt && block.timestamp < p.config.resaleEndsAt;
    }
    function isAdmissionOpen(uint256 eventId) public view existingEvent(eventId) returns (bool) {
        Policy storage p = _events[eventId];
        return p.status == EventStatus.Published && block.timestamp >= p.config.admissionStartsAt && block.timestamp < p.config.admissionEndsAt;
    }
    function isScannerAuthorized(uint256 eventId, address scanner) external view existingEvent(eventId) returns (bool) {
        return _authorizedScanners[eventId][scanner] && isAdmissionOpen(eventId);
    }
    function hasScannerPermission(uint256 eventId, address scanner) external view existingEvent(eventId) returns (bool) {
        return _authorizedScanners[eventId][scanner];
    }
    function isEventCancelled(uint256 eventId) external view existingEvent(eventId) returns (bool) {
        return _events[eventId].status == EventStatus.Cancelled;
    }
}
