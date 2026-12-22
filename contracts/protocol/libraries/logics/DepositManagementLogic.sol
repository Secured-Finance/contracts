// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.19;

// dependencies
import {EnumerableSet} from "../../../dependencies/openzeppelin/utils/structs/EnumerableSet.sol";
// interfaces
import {ILendingMarket} from "../../interfaces/ILendingMarket.sol";
import {ILendingMarketController} from "../../interfaces/ILendingMarketController.sol";
// libraries
import {AddressResolverLib} from "../AddressResolverLib.sol";
import {TransferHelper} from "../TransferHelper.sol";
import {Constants} from "../Constants.sol";
import {RoundingUint256} from "../math/RoundingUint256.sol";
// storages
import {TokenVaultStorage as Storage} from "../../storages/TokenVaultStorage.sol";

library DepositManagementLogic {
    using EnumerableSet for EnumerableSet.Bytes32Set;
    using RoundingUint256 for uint256;

    uint256 public constant MAX_DEPOSIT_CURRENCIES = 10;

    error NotEnoughDeposit(bytes32 ccy);
    error ProtocolIsInsolvent(bytes32 ccy);
    error TooManyDepositCurrencies();

    struct CalculatedFundVars {
        uint256 plusDepositAmountInAdditionalFundsCcy;
        uint256 minusDepositAmountInAdditionalFundsCcy;
        uint256 workingLendOrdersAmount;
        uint256 collateralAmount;
        uint256 lentAmount;
        uint256 workingBorrowOrdersAmount;
        uint256 debtAmount;
        uint256 borrowedAmount;
    }

    function isCovered(
        address _user,
        bytes32 _orderCcy
    ) public view returns (bool isEnoughCollateral, bool isEnoughDepositInOrderCcy) {
        ILendingMarketController.AdditionalFunds memory _funds;
        _funds.ccy = _orderCcy;

        (
            uint256 totalCollateral,
            uint256 totalUsedCollateral,
            ,
            bool isInsufficientDepositAmount
        ) = _calculateCollateral(_user, _funds, true);

        isEnoughDepositInOrderCcy = !isInsufficientDepositAmount;
        isEnoughCollateral = _isEnoughCollateral(totalCollateral, totalUsedCollateral);
    }

    function getUsedCurrencies(address _user) public view returns (bytes32[] memory) {
        bytes32[] memory depositCurrencies = Storage.slot().usedCurrencies[_user].values();
        ILendingMarketController lendingMarketController = AddressResolverLib
            .lendingMarketController();
        bytes32[] memory lendingCurrencies = lendingMarketController.getUsedCurrencies(_user);

        uint256 depositLength = depositCurrencies.length;
        uint256 lendingLength = lendingCurrencies.length;

        if (lendingLength == 0) {
            return depositCurrencies;
        }

        bytes32[] memory usedCurrencies = new bytes32[](depositLength + lendingLength);
        uint256 count = depositLength;

        for (uint256 i; i < depositLength; i++) {
            usedCurrencies[i] = depositCurrencies[i];
        }

        for (uint256 i; i < lendingLength; i++) {
            bytes32 ccy = lendingCurrencies[i];

            // Check for duplicates in depositCurrencies
            bool isDuplicate;
            for (uint256 k; k < depositLength; k++) {
                if (depositCurrencies[k] == ccy) {
                    isDuplicate = true;
                    break;
                }
            }

            if (isDuplicate) {
                continue;
            }

            // Check if there are any inactive borrow orders for this currency
            if (_hasInactiveBorrowOrders(lendingMarketController, ccy, _user)) {
                usedCurrencies[count++] = ccy;
            }
        }

        assembly {
            mstore(usedCurrencies, count)
        }

        return usedCurrencies;
    }

    function _hasInactiveBorrowOrders(
        ILendingMarketController lendingMarketController,
        bytes32 ccy,
        address user
    ) private view returns (bool) {
        ILendingMarket market = ILendingMarket(lendingMarketController.getLendingMarket(ccy));
        uint256[] memory maturities = lendingMarketController.getUsedMaturities(ccy, user);
        uint256 maturitiesLength = maturities.length;

        for (uint256 j; j < maturitiesLength; j++) {
            uint8 orderBookId = lendingMarketController.getOrderBookId(ccy, maturities[j]);
            (, uint48[] memory inActiveBorrowOrderIds) = market.getBorrowOrderIds(
                orderBookId,
                user
            );

            if (inActiveBorrowOrderIds.length != 0) {
                return true;
            }
        }

        return false;
    }

    function getDepositAmount(address _user, bytes32 _ccy) public view returns (uint256) {
        ILendingMarketController.CalculatedFunds memory funds = AddressResolverLib
            .lendingMarketController()
            .calculateFunds(_ccy, _user, Storage.slot().liquidationThresholdRate);

        return
            Storage.slot().depositAmounts[_user][_ccy] +
            funds.borrowedAmount -
            funds.lentAmount -
            funds.workingLendOrdersAmount;
    }

    function getTotalCollateralAmount(
        address _user,
        bool _useConservativePrice
    )
        public
        view
        returns (uint256 totalCollateral, uint256 totalUsedCollateral, uint256 totalDeposit)
    {
        ILendingMarketController.AdditionalFunds memory _funds;
        (totalCollateral, totalUsedCollateral, totalDeposit, ) = _calculateCollateral(
            _user,
            _funds,
            _useConservativePrice
        );
    }

    function getCollateralAmount(
        address _user,
        bytes32 _ccy
    )
        public
        view
        returns (uint256 totalCollateral, uint256 totalUsedCollateral, uint256 totalDeposit)
    {
        ILendingMarketController.CalculatedFunds memory funds = AddressResolverLib
            .lendingMarketController()
            .calculateFunds(_ccy, _user, Storage.slot().liquidationThresholdRate);

        uint256 plusDeposit = Storage.slot().depositAmounts[_user][_ccy] + funds.borrowedAmount;
        uint256 minusDeposit = funds.workingLendOrdersAmount + funds.lentAmount;
        uint256 plusCollateral = plusDeposit + funds.collateralAmount;

        totalCollateral = plusCollateral >= minusDeposit ? plusCollateral - minusDeposit : 0;
        totalUsedCollateral = funds.workingBorrowOrdersAmount + funds.debtAmount;
        totalDeposit = plusDeposit >= minusDeposit ? plusDeposit - minusDeposit : 0;
    }

    function getCoverage(
        address _user,
        bool _useConservativePrice
    ) external view returns (uint256 coverage) {
        (uint256 totalCollateral, uint256 totalUsedCollateral, ) = getTotalCollateralAmount(
            _user,
            _useConservativePrice
        );
        return _calculateCollateralUsage(totalCollateral, totalUsedCollateral);
    }

    function getTotalUnusedCollateralAmount(address _user) public view returns (uint256) {
        (uint256 totalCollateral, uint256 totalUsedCollateral, ) = getTotalCollateralAmount(
            _user,
            false
        );

        return totalCollateral > totalUsedCollateral ? totalCollateral - totalUsedCollateral : 0;
    }

    function getBorrowableAmount(address _user, bytes32 _ccy) external view returns (uint256) {
        uint256[] memory amounts = new uint256[](2);
        (amounts[0], amounts[1], ) = getTotalCollateralAmount(_user, false);
        amounts = AddressResolverLib.currencyController().convertFromBaseCurrency(_ccy, amounts);

        uint256 totalCollateralAmount = amounts[0];
        uint256 totalUsedCollateral = amounts[1];
        uint256 liquidationThresholdRate = Storage.slot().liquidationThresholdRate;

        ILendingMarketController.CalculatedFunds memory funds = AddressResolverLib
            .lendingMarketController()
            .calculateFunds(_ccy, _user, liquidationThresholdRate);

        uint256 unusedCollateralAmount = funds.claimableAmount > funds.collateralAmount
            ? funds.claimableAmount - funds.collateralAmount
            : 0;

        uint256 borrowableAmount = ((totalCollateralAmount + unusedCollateralAmount) *
            Constants.PCT_DIGIT).div(liquidationThresholdRate);

        return borrowableAmount > totalUsedCollateral ? borrowableAmount - totalUsedCollateral : 0;
    }

    function calculateCoverage(
        address _user,
        ILendingMarketController.AdditionalFunds memory _additionalFunds
    ) public view returns (uint256 coverage, bool isInsufficientDepositAmount) {
        uint256 totalCollateral;
        uint256 totalUsedCollateral;

        (
            totalCollateral,
            totalUsedCollateral,
            ,
            isInsufficientDepositAmount
        ) = _calculateCollateral(_user, _additionalFunds, true);

        coverage = _calculateCollateralUsage(totalCollateral, totalUsedCollateral);
    }

    function _calculateCollateralUsage(
        uint256 _totalCollateral,
        uint256 _totalUsedCollateral
    ) private pure returns (uint256) {
        if (_totalCollateral == 0) {
            return _totalUsedCollateral == 0 ? 0 : type(uint256).max;
        }
        return (_totalUsedCollateral * Constants.PCT_DIGIT) / _totalCollateral;
    }

    function _calculateCollateral(
        address _user,
        ILendingMarketController.AdditionalFunds memory _funds,
        bool _useConservativePrice
    )
        internal
        view
        returns (
            uint256 totalCollateral,
            uint256 totalUsedCollateral,
            uint256 totalDeposit,
            bool isInsufficientDepositAmount
        )
    {
        CalculatedFundVars memory vars;

        ILendingMarketController.CalculatedTotalFunds memory funds = AddressResolverLib
            .lendingMarketController()
            .calculateTotalFundsInBaseCurrency(
                _user,
                _funds,
                Storage.slot().liquidationThresholdRate,
                _useConservativePrice
            );

        vars.plusDepositAmountInAdditionalFundsCcy = funds.plusDepositAmountInAdditionalFundsCcy;
        vars.minusDepositAmountInAdditionalFundsCcy = funds.minusDepositAmountInAdditionalFundsCcy;
        vars.workingLendOrdersAmount = funds.workingLendOrdersAmount;
        vars.collateralAmount = funds.collateralAmount;
        vars.lentAmount = funds.lentAmount;
        vars.workingBorrowOrdersAmount = funds.workingBorrowOrdersAmount;
        vars.debtAmount = funds.debtAmount;
        vars.borrowedAmount = funds.borrowedAmount;

        // Check if the user has enough deposit amount in the selected currency.
        if (
            vars.plusDepositAmountInAdditionalFundsCcy +
                Storage.slot().depositAmounts[_user][_funds.ccy] <
            vars.minusDepositAmountInAdditionalFundsCcy
        ) {
            isInsufficientDepositAmount = true;
        }

        uint256 totalInternalDepositAmount = _getTotalInternalDepositAmountInBaseCurrency(_user);

        uint256 plusDeposit = totalInternalDepositAmount + vars.borrowedAmount;
        uint256 minusDeposit = vars.workingLendOrdersAmount + vars.lentAmount;
        uint256 plusCollateral = plusDeposit + vars.collateralAmount;

        totalCollateral = plusCollateral >= minusDeposit ? plusCollateral - minusDeposit : 0;
        totalUsedCollateral = vars.workingBorrowOrdersAmount + vars.debtAmount;
        totalDeposit = plusDeposit >= minusDeposit ? plusDeposit - minusDeposit : 0;
    }

    function getWithdrawableCollateral(address _user) public view returns (uint256) {
        (
            uint256 totalCollateral,
            uint256 totalUsedCollateral,
            uint256 totalDeposit
        ) = getTotalCollateralAmount(_user, true);

        return
            totalUsedCollateral == 0
                ? totalDeposit
                : _calculateWithdrawableCollateral(
                    totalCollateral,
                    totalUsedCollateral,
                    totalDeposit
                );
    }

    function getWithdrawableCollateral(
        bytes32 _ccy,
        address _user
    ) public view returns (uint256 withdrawableAmount) {
        uint256 depositAmount = getDepositAmount(_user, _ccy);
        if (Storage.slot().collateralCurrencies.contains(_ccy)) {
            (
                uint256 totalCollateral,
                uint256 totalUsedCollateral,
                uint256 totalDeposit
            ) = getTotalCollateralAmount(_user, true);

            if (
                totalUsedCollateral == 0 ||
                _isCoveredAfterWithdrawal(
                    _user,
                    _ccy,
                    depositAmount,
                    totalCollateral,
                    totalUsedCollateral
                )
            ) {
                return depositAmount;
            }

            uint256 maxWithdrawInBaseCurrency = _calculateWithdrawableCollateral(
                totalCollateral,
                totalUsedCollateral,
                totalDeposit
            );

            uint256 maxWithdraw = AddressResolverLib.currencyController().convertFromBaseCurrency(
                _ccy,
                maxWithdrawInBaseCurrency
            );

            withdrawableAmount = depositAmount >= maxWithdraw ? maxWithdraw : depositAmount;
        } else {
            withdrawableAmount = depositAmount;
        }
    }

    function _calculateWithdrawableCollateral(
        uint256 _totalCollateral,
        uint256 _totalUsedCollateral,
        uint256 _totalDeposit
    ) private view returns (uint256) {
        if (
            _totalCollateral * Constants.PCT_DIGIT <=
            _totalUsedCollateral * Storage.slot().liquidationThresholdRate
        ) {
            return 0;
        }

        // NOTE: The formula is:
        // maxWithdraw = totalCollateral - (totalUsedCollateral * liquidationThresholdRate)
        uint256 maxWithdraw = (_totalCollateral *
            Constants.PCT_DIGIT -
            _totalUsedCollateral *
            Storage.slot().liquidationThresholdRate).div(Constants.PCT_DIGIT);

        return maxWithdraw >= _totalDeposit ? _totalDeposit : maxWithdraw;
    }

    function _isCoveredAfterWithdrawal(
        address _user,
        bytes32 _ccy,
        uint256 _withdrawalAmount,
        uint256 _totalCollateral,
        uint256 _totalUsedCollateral
    ) private view returns (bool) {
        uint256 depositAmount = Storage.slot().depositAmounts[_user][_ccy];
        if (_withdrawalAmount > depositAmount) {
            return false;
        }

        // Compare the collateral value of the deposit before and after the withdrawal to get the
        // exact reduction in base currency. Converting the withdrawal amount itself is not
        // equivalent because each conversion is rounded independently.
        uint256[] memory collateralAmounts = new uint256[](2);
        collateralAmounts[0] = depositAmount;
        collateralAmounts[1] = depositAmount - _withdrawalAmount;
        collateralAmounts = AddressResolverLib.currencyController().convertToBaseCurrency(
            _ccy,
            collateralAmounts
        );

        uint256 collateralAmountBefore = collateralAmounts[0];
        uint256 collateralAmountAfter = collateralAmounts[1];
        uint256 collateralReduction = collateralAmountBefore > collateralAmountAfter
            ? collateralAmountBefore - collateralAmountAfter
            : 0;
        uint256 remainingCollateral = _totalCollateral > collateralReduction
            ? _totalCollateral - collateralReduction
            : 0;

        return _isEnoughCollateral(remainingCollateral, _totalUsedCollateral);
    }

    function _isEnoughCollateral(
        uint256 _totalCollateral,
        uint256 _totalUsedCollateral
    ) private view returns (bool) {
        return
            _totalUsedCollateral == 0 ||
            _totalCollateral * Constants.PCT_DIGIT >=
            _totalUsedCollateral * Storage.slot().liquidationThresholdRate;
    }

    function canDepositCurrency(address _user, bytes32 _ccy) public view returns (bool) {
        EnumerableSet.Bytes32Set storage currencySet = Storage.slot().usedCurrencies[_user];
        return currencySet.contains(_ccy) || currencySet.length() < MAX_DEPOSIT_CURRENCIES;
    }

    function addDepositAmount(address _user, bytes32 _ccy, uint256 _amount) public {
        Storage.slot().depositAmounts[_user][_ccy] += _amount;
        Storage.slot().usedCurrencies[_user].add(_ccy);
    }

    function removeDepositAmount(address _user, bytes32 _ccy, uint256 _amount) public {
        uint256 currentAmount = Storage.slot().depositAmounts[_user][_ccy];
        if (currentAmount < _amount) {
            revert NotEnoughDeposit({ccy: _ccy});
        }

        if (currentAmount == _amount) {
            Storage.slot().usedCurrencies[_user].remove(_ccy);
        }

        Storage.slot().depositAmounts[_user][_ccy] -= _amount;
    }

    function executeForcedReset(
        address _user,
        bytes32 _ccy
    ) external returns (uint256 removedAmount) {
        removedAmount = Storage.slot().depositAmounts[_user][_ccy];
        Storage.slot().depositAmounts[_user][_ccy] = 0;

        Storage.slot().usedCurrencies[_user].remove(_ccy);
    }

    function deposit(address _caller, bytes32 _ccy, uint256 _amount, address _onBehalfOf) public {
        if (!canDepositCurrency(_onBehalfOf, _ccy)) {
            revert TooManyDepositCurrencies();
        }

        TransferHelper.depositAssets(
            Storage.slot().tokenAddresses[_ccy],
            _caller,
            address(this),
            _amount
        );

        addDepositAmount(_onBehalfOf, _ccy, _amount);
        Storage.slot().totalDepositAmount[_ccy] += _amount;
    }

    function withdraw(
        address _user,
        bytes32 _ccy,
        uint256 _amount
    ) public returns (uint256 withdrawableAmount) {
        withdrawableAmount = getWithdrawableCollateral(_ccy, _user);
        withdrawableAmount = _amount > withdrawableAmount ? withdrawableAmount : _amount;

        if (Storage.slot().totalDepositAmount[_ccy] < withdrawableAmount) {
            revert ProtocolIsInsolvent({ccy: _ccy});
        }

        Storage.slot().totalDepositAmount[_ccy] -= withdrawableAmount;
        removeDepositAmount(_user, _ccy, withdrawableAmount);

        TransferHelper.withdrawAssets(
            Storage.slot().tokenAddresses[_ccy],
            _user,
            withdrawableAmount
        );

        return withdrawableAmount;
    }

    function getLiquidationAmount(
        address _user,
        bytes32 _liquidationCcy,
        uint256 _liquidationAmountMaximum
    ) public view returns (uint256 liquidationAmount, uint256 protocolFee, uint256 liquidatorFee) {
        (
            uint256 totalCollateralInBaseCcy,
            uint256 totalUsedCollateralInBaseCcy,

        ) = getTotalCollateralAmount(_user, false);

        if (totalUsedCollateralInBaseCcy == 0) {
            return (0, 0, 0);
        }

        (uint256 collateralAmount, , ) = getCollateralAmount(_user, _liquidationCcy);

        if (collateralAmount == 0) {
            return (0, 0, 0);
        }

        uint256 liquidationAmountInBaseCcy = 0;
        uint256 coveredRatio = (totalCollateralInBaseCcy * Constants.PCT_DIGIT).div(
            totalUsedCollateralInBaseCcy
        );

        if (coveredRatio < Storage.slot().fullLiquidationThresholdRate) {
            liquidationAmountInBaseCcy = totalUsedCollateralInBaseCcy;
        } else if (coveredRatio < Storage.slot().liquidationThresholdRate) {
            liquidationAmountInBaseCcy = totalUsedCollateralInBaseCcy.div(2);
        }

        uint256[] memory amountsInBaseCcy = new uint256[](2);
        amountsInBaseCcy[0] = liquidationAmountInBaseCcy;
        amountsInBaseCcy[1] = totalCollateralInBaseCcy;

        uint256[] memory amounts = AddressResolverLib.currencyController().convertFromBaseCurrency(
            _liquidationCcy,
            amountsInBaseCcy
        );

        liquidationAmount = amounts[0];
        uint256 totalCollateralAmount = amounts[1];

        if (liquidationAmount > _liquidationAmountMaximum) {
            liquidationAmount = _liquidationAmountMaximum;
        }

        (protocolFee, liquidatorFee) = calculateLiquidationFees(liquidationAmount);

        uint256 liquidationTotalAmount = liquidationAmount + protocolFee + liquidatorFee;

        // NOTE: If `totalCollateralAmount > collateralAmount` is true, it means that a user has collateral in other currencies
        // In this case, this liquidation is not covered by the reserve fund.
        // Therefore, we need to keep the total liquidation amount within the maximum amount.
        if (liquidationTotalAmount > collateralAmount && totalCollateralAmount > collateralAmount) {
            liquidationTotalAmount = collateralAmount;
            uint256 liquidatorFeeRate = Storage.slot().liquidatorFeeRate;
            uint256 liquidationProtocolFeeRate = Storage.slot().liquidationProtocolFeeRate;

            protocolFee = (liquidationTotalAmount * liquidationProtocolFeeRate).div(
                Constants.PCT_DIGIT + liquidatorFeeRate + liquidationProtocolFeeRate
            );
            liquidatorFee = (liquidationTotalAmount * liquidatorFeeRate).div(
                Constants.PCT_DIGIT + liquidatorFeeRate + liquidationProtocolFeeRate
            );
            liquidationAmount = liquidationTotalAmount - protocolFee - liquidatorFee;
        }
    }

    function calculateLiquidationFees(
        uint256 _amount
    ) public view returns (uint256 protocolFee, uint256 liquidatorFee) {
        protocolFee = (_amount * Storage.slot().liquidationProtocolFeeRate).div(
            Constants.PCT_DIGIT
        );
        liquidatorFee = (_amount * Storage.slot().liquidatorFeeRate).div(Constants.PCT_DIGIT);
    }

    function transferFrom(
        bytes32 _ccy,
        address _from,
        address _to,
        uint256 _amount
    ) external returns (uint256 untransferredAmount) {
        uint256 depositAmount = getDepositAmount(_from, _ccy);
        uint256 amount = depositAmount >= _amount ? _amount : depositAmount;
        untransferredAmount = _amount - amount;

        removeDepositAmount(_from, _ccy, amount);
        addDepositAmount(_to, _ccy, amount);
    }

    /**
     * @notice Gets the total of amount deposited in the user's collateral of all currencies
     *  in this contract by converting it to ETH.
     * @param _user Address of collateral user
     * @return totalDepositAmount The total deposited amount in the base currency
     */
    function _getTotalInternalDepositAmountInBaseCurrency(
        address _user
    ) internal view returns (uint256 totalDepositAmount) {
        EnumerableSet.Bytes32Set storage currencies = Storage.slot().usedCurrencies[_user];
        uint256 length = currencies.length();

        for (uint256 i; i < length; i++) {
            bytes32 ccy = currencies.at(i);
            if (Storage.slot().collateralCurrencies.contains(ccy)) {
                uint256 depositAmount = Storage.slot().depositAmounts[_user][ccy];
                totalDepositAmount += AddressResolverLib.currencyController().convertToBaseCurrency(
                    ccy,
                    depositAmount
                );
            }
        }

        return totalDepositAmount;
    }
}
