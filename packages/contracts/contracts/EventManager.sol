
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {
    AccessControlDefaultAdminRules
} from "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";

/// @title ProleTicket EventManager
/// @notice Manages event policies, lifecycle and scanner authorization.
/// @dev Independent of the underlying ticket token standard.
contract EventManager is AccessControlDefaultAdminRules {

    // ------------------------------------------------------------
    // Roles
    // ------------------------------------------------------------

    bytes32 public constant ORGANIZER_ROLE =
        keccak256("ORGANIZER_ROLE");

    // ------------------------------------------------------------
    // Event lifecycle
    // ------------------------------------------------------------

    enum EventStatus {
        Draft,
        Published,
        Cancelled,
        Completed
    }

    // ------------------------------------------------------------
    // Data structures
    // ------------------------------------------------------------

    struct EventConfig {
        uint256 maxSupply;
        uint256 faceValueMinor;
        uint256 maxResalePriceMinor;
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

    // ------------------------------------------------------------
    // Storage
    // ------------------------------------------------------------

    uint256 public nextEventId = 1;

    mapping(uint256 => Policy) private _events;

    mapping(uint256 => mapping(address => bool))
        private _authorizedScanners;

    // ------------------------------------------------------------
    // Custom errors
    // ------------------------------------------------------------

    error EventNotFound(uint256 eventId);

    error NotEventOrganizer(
        uint256 eventId,
        address caller
    );

    error InvalidSupply();

    error InvalidFaceValue();

    error InvalidResalePrice();

    error InvalidSchedule();

    error InvalidEventState(
        uint256 eventId,
        EventStatus currentStatus
    );

    error SaleAlreadyClosed(uint256 eventId);

    error AdmissionAlreadyClosed(uint256 eventId);

    error EventNotFinished(uint256 eventId);

    error InvalidScanner();

    // ------------------------------------------------------------
    // Blockchain events
    // ------------------------------------------------------------

    event EventCreated(
        uint256 indexed eventId,
        address indexed organizer,
        uint256 maxSupply,
        uint256 faceValueMinor,
        uint256 maxResalePriceMinor
    );

    event EventPublished(
        uint256 indexed eventId,
        address indexed organizer
    );

    event EventCancelled(
        uint256 indexed eventId,
        address indexed organizer
    );

    event EventFinalized(
        uint256 indexed eventId,
        address indexed organizer
    );

    event ScannerAuthorized(
        uint256 indexed eventId,
        address indexed scanner,
        bool approved
    );

    // ------------------------------------------------------------
    // Constructor
    // ------------------------------------------------------------

    constructor(address administrator)
        AccessControlDefaultAdminRules(
            1 days,
            administrator
        )
    {}

    // ------------------------------------------------------------
    // Modifiers
    // ------------------------------------------------------------

    modifier existingEvent(uint256 eventId) {
        if (!eventExists(eventId)) {
            revert EventNotFound(eventId);
        }

        _;
    }

    modifier onlyEventOrganizer(uint256 eventId) {
        _checkRole(ORGANIZER_ROLE);

        if (_events[eventId].organizer != msg.sender) {
            revert NotEventOrganizer(
                eventId,
                msg.sender
            );
        }

        _;
    }

    // ------------------------------------------------------------
    // Event creation
    // ------------------------------------------------------------

    /// @notice Creates a new event in Draft state.
    /// @param config Immutable ticketing policy.
    /// @return eventId Identifier of the newly created event.
    function createEvent(EventConfig calldata config)
        external
        onlyRole(ORGANIZER_ROLE)
        returns (uint256 eventId)
    {
        _validateConfig(config);

        eventId = nextEventId;
        nextEventId += 1;

        Policy storage policy = _events[eventId];

        policy.organizer = msg.sender;
        policy.status = EventStatus.Draft;
        policy.config = config;

        emit EventCreated(
            eventId,
            msg.sender,
            config.maxSupply,
            config.faceValueMinor,
            config.maxResalePriceMinor
        );
    }

    // ------------------------------------------------------------
    // Event publication
    // ------------------------------------------------------------

    /// @notice Publishes a draft event.
    function publishEvent(uint256 eventId)
        external
        existingEvent(eventId)
        onlyEventOrganizer(eventId)
    {
        Policy storage policy = _events[eventId];

        if (policy.status != EventStatus.Draft) {
            revert InvalidEventState(
                eventId,
                policy.status
            );
        }

        if (block.timestamp >= policy.config.saleEndsAt) {
            revert SaleAlreadyClosed(eventId);
        }

        policy.status = EventStatus.Published;

        emit EventPublished(
            eventId,
            msg.sender
        );
    }

    // ------------------------------------------------------------
    // Event cancellation
    // ------------------------------------------------------------

    /// @notice Cancels a draft or published event.
    /// @dev Cancellation is terminal.
    function cancelEvent(uint256 eventId)
        external
        existingEvent(eventId)
        onlyEventOrganizer(eventId)
    {
        Policy storage policy = _events[eventId];

        if (
            policy.status != EventStatus.Draft &&
            policy.status != EventStatus.Published
        ) {
            revert InvalidEventState(
                eventId,
                policy.status
            );
        }

        policy.status = EventStatus.Cancelled;

        emit EventCancelled(
            eventId,
            msg.sender
        );
    }

    // ------------------------------------------------------------
    // Event finalization
    // ------------------------------------------------------------

    /// @notice Completes an event after admission closes.
    function finalizeEvent(uint256 eventId)
        external
        existingEvent(eventId)
        onlyEventOrganizer(eventId)
    {
        Policy storage policy = _events[eventId];

        if (policy.status != EventStatus.Published) {
            revert InvalidEventState(
                eventId,
                policy.status
            );
        }

        if (
            block.timestamp <
            policy.config.admissionEndsAt
        ) {
            revert EventNotFinished(eventId);
        }

        policy.status = EventStatus.Completed;

        emit EventFinalized(
            eventId,
            msg.sender
        );
    }

    // ------------------------------------------------------------
    // Scanner authorization
    // ------------------------------------------------------------

    /// @notice Approves or revokes a scanner for one event.
    /// @dev Administrators may revoke scanners as an emergency
    ///      measure but cannot grant them on an organizer's behalf.
    function setScannerRole(
        uint256 eventId,
        address scanner,
        bool approved
    )
        external
        existingEvent(eventId)
    {
        Policy storage policy = _events[eventId];

        bool isOrganizer =
            hasRole(ORGANIZER_ROLE, msg.sender) &&
            policy.organizer == msg.sender;

        bool isEmergencyRevocation =
            !approved &&
            hasRole(DEFAULT_ADMIN_ROLE, msg.sender);

        if (!isOrganizer && !isEmergencyRevocation) {
            revert NotEventOrganizer(
                eventId,
                msg.sender
            );
        }

        if (scanner == address(0)) {
            revert InvalidScanner();
        }

        if (
            approved &&
            policy.status != EventStatus.Draft &&
            policy.status != EventStatus.Published
        ) {
            revert InvalidEventState(
                eventId,
                policy.status
            );
        }

        if (
            approved &&
            block.timestamp >= policy.config.admissionEndsAt
        ) {
            revert AdmissionAlreadyClosed(eventId);
        }

        // Repeated identical operations are harmless.
        if (
            _authorizedScanners[eventId][scanner] ==
            approved
        ) {
            return;
        }

        _authorizedScanners[eventId][scanner] = approved;

        emit ScannerAuthorized(
            eventId,
            scanner,
            approved
        );
    }

    // ------------------------------------------------------------
    // Public policy retrieval
    // ------------------------------------------------------------

    /// @notice Determines whether an event exists.
    function eventExists(uint256 eventId)
        public
        view
        returns (bool)
    {
        return _events[eventId].organizer != address(0);
    }

    /// @notice Returns an event's authoritative policy.
    function getPolicy(uint256 eventId)
        external
        view
        existingEvent(eventId)
        returns (Policy memory)
    {
        return _events[eventId];
    }

    /// @notice Returns the number of registered events.
    function eventCount()
        external
        view
        returns (uint256)
    {
        return nextEventId - 1;
    }

    // ------------------------------------------------------------
    // Eligibility helpers
    // ------------------------------------------------------------

    /// @notice Checks event-level primary sale eligibility.
    function isPrimarySaleOpen(uint256 eventId)
        external
        view
        existingEvent(eventId)
        returns (bool)
    {
        Policy storage policy = _events[eventId];

        return
            policy.status == EventStatus.Published &&
            block.timestamp >= policy.config.saleStartsAt &&
            block.timestamp < policy.config.saleEndsAt;
    }

    /// @notice Checks event-level resale eligibility.
    function isResaleOpen(uint256 eventId)
        external
        view
        existingEvent(eventId)
        returns (bool)
    {
        Policy storage policy = _events[eventId];

        return
            policy.status == EventStatus.Published &&
            block.timestamp >= policy.config.saleStartsAt &&
            block.timestamp < policy.config.resaleEndsAt;
    }

    /// @notice Checks event-level admission eligibility.
    function isAdmissionOpen(uint256 eventId)
        public
        view
        existingEvent(eventId)
        returns (bool)
    {
        Policy storage policy = _events[eventId];

        return
            policy.status == EventStatus.Published &&
            block.timestamp >= policy.config.admissionStartsAt &&
            block.timestamp < policy.config.admissionEndsAt;
    }

    /// @notice Checks effective scanner permission.
    /// @dev Admission must also be open.
    function isScannerAuthorized(
        uint256 eventId,
        address scanner
    )
        external
        view
        existingEvent(eventId)
        returns (bool)
    {
        return
            _authorizedScanners[eventId][scanner] &&
            isAdmissionOpen(eventId);
    }

    /// @notice Returns the configured scanner permission,
    ///         independently of the current admission window.
    function hasScannerPermission(
        uint256 eventId,
        address scanner
    )
        external
        view
        existingEvent(eventId)
        returns (bool)
    {
        return _authorizedScanners[eventId][scanner];
    }

    /// @notice Determines whether an event has been cancelled.
    function isEventCancelled(uint256 eventId)
        external
        view
        existingEvent(eventId)
        returns (bool)
    {
        return
            _events[eventId].status ==
            EventStatus.Cancelled;
    }

    // ------------------------------------------------------------
    // Internal policy validation
    // ------------------------------------------------------------

    function _validateConfig(EventConfig calldata config)
        private
        view
    {
        if (config.maxSupply == 0) {
            revert InvalidSupply();
        }

        if (config.faceValueMinor == 0) {
            revert InvalidFaceValue();
        }

        if (
            config.maxResalePriceMinor >
            config.faceValueMinor
        ) {
            revert InvalidResalePrice();
        }

        if (
            config.saleStartsAt < block.timestamp ||
            config.saleStartsAt >= config.saleEndsAt ||
            config.saleEndsAt > config.resaleEndsAt ||
            config.resaleEndsAt > config.admissionStartsAt ||
            config.admissionStartsAt >= config.admissionEndsAt
        ) {
            revert InvalidSchedule();
        }
    }
}
