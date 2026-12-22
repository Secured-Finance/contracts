import { SignerWithAddress } from '@nomiclabs/hardhat-ethers/signers';
import { expect } from 'chai';
import { BigNumber, Contract } from 'ethers';
import { ethers } from 'hardhat';

import { Side } from '../../utils/constants';
import { hexETH, hexWFIL } from '../../utils/strings';
import {
  FULL_LIQUIDATION_THRESHOLD_RATE,
  LIQUIDATION_PROTOCOL_FEE_RATE,
  LIQUIDATION_THRESHOLD_RATE,
  LIQUIDATOR_FEE_RATE,
  PCT_DIGIT,
} from '../common/constants';
import { wFilToETHRate } from '../common/currencies';
import { deployContracts } from '../common/deployment';
import {
  calculateFutureValue,
  calculateOrderFee,
  getAmountWithOrderFee,
} from '../common/orders';
import { Signers, getPermitSignature } from '../common/signers';

describe('Integration Test: Order Book', async () => {
  let owner: SignerWithAddress;
  let alice: SignerWithAddress;
  let bob: SignerWithAddress;
  let carol: SignerWithAddress;
  let dave: SignerWithAddress;

  let currencyController: Contract;
  let tokenVault: Contract;
  let lendingMarketController: Contract;
  let lendingMarketReader: Contract;
  let wFILToken: Contract;

  let fundManagementLogic: Contract;
  let orderActionLogic: Contract;

  let genesisDate: number;
  let filLendingMarket: Contract;
  let ethLendingMarket: Contract;
  let filMaturities: BigNumber[];
  let ethMaturities: BigNumber[];
  let filOrderBookIds: BigNumber[];
  let ethOrderBookIds: BigNumber[];

  let signers: Signers;

  const initialETHBalance = BigNumber.from('10000000000000000000');
  const initialFILBalance = BigNumber.from('1000000000000000000000');

  const getUsers = async (count: number) =>
    signers.get(count, async (signer) => {
      await wFILToken
        .connect(owner)
        .transfer(signer.address, initialFILBalance);
    });

  before('Deploy Contracts', async () => {
    signers = new Signers(await ethers.getSigners());
    [owner] = await signers.get(1);

    ({
      genesisDate,
      fundManagementLogic,
      currencyController,
      tokenVault,
      lendingMarketController,
      lendingMarketReader,
      wFILToken,
      orderActionLogic,
    } = await deployContracts());

    await tokenVault.updateLiquidationConfiguration(
      LIQUIDATION_THRESHOLD_RATE,
      FULL_LIQUIDATION_THRESHOLD_RATE,
      LIQUIDATION_PROTOCOL_FEE_RATE,
      LIQUIDATOR_FEE_RATE,
    );

    await tokenVault.updateCurrency(hexETH, true);

    // Deploy Lending Markets for FIL market
    for (let i = 0; i < 8; i++) {
      await lendingMarketController.createOrderBook(
        hexWFIL,
        genesisDate,
        genesisDate,
      );
      await lendingMarketController.createOrderBook(
        hexETH,
        genesisDate,
        genesisDate,
      );
    }

    filLendingMarket = await lendingMarketController
      .getLendingMarket(hexWFIL)
      .then((address) => ethers.getContractAt('LendingMarket', address));
    ethLendingMarket = await lendingMarketController
      .getLendingMarket(hexETH)
      .then((address) => ethers.getContractAt('LendingMarket', address));

    filOrderBookIds = await lendingMarketController.getOrderBookIds(hexWFIL);
    ethOrderBookIds = await lendingMarketController.getOrderBookIds(hexETH);

    orderActionLogic = orderActionLogic.attach(filLendingMarket.address);
  });

  describe('Market orders', async () => {
    describe('Add orders using the same currency as the collateral, Fill the order, Unwind the ETH borrowing order', async () => {
      const orderAmount = initialETHBalance.div(5);
      const depositAmount = orderAmount.mul(3).div(2);

      before(async () => {
        [alice, bob, carol] = await getUsers(3);
        ethMaturities = await lendingMarketController.getMaturities(hexETH);
      });

      it('Create orders', async () => {
        await tokenVault
          .connect(carol)
          .deposit(hexETH, initialETHBalance.div(3), {
            value: initialETHBalance.div(3),
          });

        await lendingMarketController
          .connect(carol)
          .executeOrder(hexETH, ethMaturities[0], Side.BORROW, '1000', '9800');

        await lendingMarketController
          .connect(carol)
          .executeOrder(hexETH, ethMaturities[0], Side.LEND, '1000', '9400');
      });

      it('Deposit ETH', async () => {
        await tokenVault.connect(alice).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmount);
      });

      it('Fill an order on the ETH market', async () => {
        await lendingMarketController
          .connect(bob)
          .depositAndExecuteOrder(
            hexETH,
            ethMaturities[0],
            Side.LEND,
            orderAmount,
            '9600',
            { value: orderAmount },
          );

        const { blockHash } = await lendingMarketController
          .connect(alice)
          .executeOrder(
            hexETH,
            ethMaturities[0],
            Side.BORROW,
            orderAmount,
            '9600',
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmount,
          '9600',
          ethMaturities[0].sub(timestamp),
        );

        const [aliceFV, bobFV] = await Promise.all(
          [alice, bob].map(({ address }) =>
            lendingMarketController
              .getPosition(hexETH, ethMaturities[0], address)
              .then(({ futureValue }) => futureValue),
          ),
        );

        expect(bobFV.sub(orderAmount.mul(10).div(8))).lte(1);
        expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
      });

      it('Check collateral', async () => {
        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );
        const bobDepositAmount = await tokenVault.getDepositAmount(
          bob.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmount.add(orderAmount));
        expect(bobDepositAmount).to.equal('0');
      });

      it('Unwind all positions', async () => {
        await lendingMarketController
          .connect(carol)
          .depositAndExecuteOrder(
            hexETH,
            ethMaturities[0],
            Side.BORROW,
            orderAmount.mul(2),
            '9600',
            { value: orderAmount.mul(2) },
          );

        await expect(
          lendingMarketController
            .connect(alice)
            .unwindPosition(hexETH, ethMaturities[0]),
        ).to.emit(fundManagementLogic, 'OrderFilled');

        const { futureValue: aliceFV } =
          await lendingMarketController.getPosition(
            hexETH,
            ethMaturities[0],
            alice.address,
          );

        expect(aliceFV).to.equal(0);
      });

      it('Cleanup funds', async () => {
        const currenciesBeforeCleanup =
          await lendingMarketController.getUsedCurrencies(alice.address);
        expect(currenciesBeforeCleanup.includes(hexETH)).to.equal(true);

        await lendingMarketController.cleanUpFunds(hexETH, alice.address);

        const currenciesAfterCleanup =
          await lendingMarketController.getUsedCurrencies(alice.address);
        expect(currenciesAfterCleanup.includes(hexETH)).to.equal(false);
      });

      after(async () => {
        const { activeOrders } = await lendingMarketReader[
          'getOrders(bytes32,address)'
        ](hexETH, carol.address);

        for (const order of activeOrders) {
          await lendingMarketController
            .connect(carol)
            .cancelOrder(hexETH, order.maturity, order.orderId);
        }
      });
    });

    describe('Add orders using the different currency as the collateral, Fill the order, Unwind the non-ETH borrowing order', async () => {
      const depositAmount = initialETHBalance.div(5);
      const orderAmount = depositAmount
        .mul(3)
        .div(5)
        .mul(BigNumber.from(10).pow(18))
        .div(wFilToETHRate);

      before(async () => {
        [alice, bob, carol, dave] = await getUsers(4);
        filMaturities = await lendingMarketController.getMaturities(hexWFIL);
      });

      after(async () => {
        const { activeOrders } = await lendingMarketReader[
          'getOrders(bytes32,address)'
        ](hexWFIL, dave.address);

        for (const order of activeOrders) {
          await lendingMarketController
            .connect(dave)
            .cancelOrder(hexWFIL, order.maturity, order.orderId);
        }
      });

      it('Deposit ETH ', async () => {
        await tokenVault.connect(alice).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmount);
      });

      it('Fill an order on the FIL market', async () => {
        await wFILToken
          .connect(bob)
          .approve(tokenVault.address, initialFILBalance);

        await lendingMarketController
          .connect(bob)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount,
            '9600',
          );

        const { blockHash } = await lendingMarketController
          .connect(alice)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmount,
            '9600',
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmount,
          '9600',
          filMaturities[0].sub(timestamp),
        );

        const [aliceFV, bobFV] = await Promise.all(
          [alice, bob].map(({ address }) =>
            lendingMarketController
              .getPosition(hexWFIL, filMaturities[0], address)
              .then(({ futureValue }) => futureValue),
          ),
        );

        expect(bobFV.sub(orderAmount.mul(10).div(8))).lte(1);
        expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
      });

      it('Check collateral', async () => {
        const aliceFILDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexWFIL,
        );
        const bobFILDepositAmount = await tokenVault.getDepositAmount(
          bob.address,
          hexWFIL,
        );

        expect(aliceFILDepositAmount).to.equal(orderAmount);
        expect(bobFILDepositAmount).to.equal('0');
      });

      it('Unwind all positions', async () => {
        await tokenVault.connect(dave).deposit(hexETH, depositAmount.mul(2), {
          value: depositAmount.mul(2),
        });

        await lendingMarketController
          .connect(dave)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmount.mul(2),
            '9600',
          );

        await expect(
          lendingMarketController
            .connect(alice)
            .unwindPosition(hexWFIL, filMaturities[0]),
        ).to.be.revertedWith('NotEnoughDeposit');

        // Deposit the amount that is not enough due to fees being deducted.
        await wFILToken
          .connect(alice)
          .approve(tokenVault.address, orderAmount.div(30));
        await tokenVault.connect(alice).deposit(hexWFIL, orderAmount.div(30));

        await expect(
          lendingMarketController
            .connect(alice)
            .unwindPosition(hexWFIL, filMaturities[0]),
        ).to.emit(fundManagementLogic, 'OrderFilled');

        const { futureValue: aliceFV } =
          await lendingMarketController.getPosition(
            hexWFIL,
            filMaturities[0],
            alice.address,
          );

        expect(aliceFV).to.equal(0);
      });

      it('Cleanup funds', async () => {
        const currenciesBeforeCleanup =
          await lendingMarketController.getUsedCurrencies(alice.address);
        expect(currenciesBeforeCleanup.includes(hexWFIL)).to.equal(true);

        await lendingMarketController.cleanUpFunds(hexWFIL, alice.address);

        const currenciesAfterCleanup =
          await lendingMarketController.getUsedCurrencies(alice.address);
        expect(currenciesAfterCleanup.includes(hexWFIL)).to.equal(false);
      });
    });

    describe('Fill the order, Unwind the lending order', async () => {
      const depositAmount = initialETHBalance.div(5);
      const orderAmount = depositAmount
        .mul(3)
        .div(5)
        .mul(BigNumber.from(10).pow(18))
        .div(wFilToETHRate);

      before(async () => {
        [alice, bob, carol] = await getUsers(3);
        filMaturities = await lendingMarketController.getMaturities(hexWFIL);
      });

      after(async () => {
        const { activeOrders } = await lendingMarketReader[
          'getOrders(bytes32,address)'
        ](hexWFIL, carol.address);

        for (const order of activeOrders) {
          await lendingMarketController
            .connect(carol)
            .cancelOrder(hexWFIL, order.maturity, order.orderId);
        }
      });

      it('Deposit ETH ', async () => {
        await tokenVault.connect(alice).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmount);
      });

      it('Fill an order on the FIL market', async () => {
        await wFILToken
          .connect(bob)
          .approve(tokenVault.address, initialFILBalance);

        await lendingMarketController
          .connect(bob)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount,
            '9600',
          );

        const { blockHash } = await lendingMarketController
          .connect(alice)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmount,
            '0',
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmount,
          '9600',
          filMaturities[0].sub(timestamp),
        );

        const [aliceFV, bobFV] = await Promise.all(
          [alice, bob].map(({ address }) =>
            lendingMarketController
              .getPosition(hexWFIL, filMaturities[0], address)
              .then(({ futureValue }) => futureValue),
          ),
        );

        expect(bobFV.sub(orderAmount.mul(10).div(8))).lte(1);
        expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
      });

      it('Check lending position', async () => {
        const { futureValue: bobFV } =
          await lendingMarketController.getPosition(
            hexWFIL,
            filMaturities[0],
            bob.address,
          );

        expect(bobFV).to.equal(calculateFutureValue(orderAmount, '9600'));
      });

      it('Unwind a lending position', async () => {
        await wFILToken
          .connect(carol)
          .approve(tokenVault.address, orderAmount.mul(2));

        await lendingMarketController
          .connect(carol)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount,
            '9600',
          );

        const tx = await lendingMarketController
          .connect(bob)
          .unwindPosition(hexWFIL, filMaturities[0]);

        await expect(tx).to.emit(fundManagementLogic, 'OrderFilled');

        const { futureValue: bobFV } =
          await lendingMarketController.getPosition(
            hexWFIL,
            filMaturities[0],
            bob.address,
          );

        expect(bobFV).to.equal(0);

        const { timestamp } = await ethers.provider.getBlock(tx.blockHash);
        const bobFILDepositAmount = await tokenVault.getDepositAmount(
          bob.address,
          hexWFIL,
        );

        expect(
          bobFILDepositAmount
            .sub(
              getAmountWithOrderFee(
                Side.BORROW,
                orderAmount,
                filMaturities[0].sub(timestamp),
              ),
            )
            .abs(1),
        ).to.lte(1);
      });

      it('Cleanup funds', async () => {
        const currenciesBeforeCleanup =
          await lendingMarketController.getUsedCurrencies(bob.address);
        expect(currenciesBeforeCleanup.includes(hexWFIL)).to.equal(true);

        await lendingMarketController.cleanUpFunds(hexWFIL, bob.address);

        const currenciesAfterCleanup =
          await lendingMarketController.getUsedCurrencies(bob.address);
        expect(currenciesAfterCleanup.includes(hexWFIL)).to.equal(false);
      });
    });

    describe('Fill orders in multiple markets, Unwind partially', async () => {
      const depositAmount = initialETHBalance.div(5);
      const orderAmountInETH = depositAmount.mul(2).div(5);
      const orderAmountInFIL = orderAmountInETH
        .mul(BigNumber.from(10).pow(18))
        .div(wFilToETHRate);

      before(async () => {
        [alice, bob, carol, dave] = await getUsers(4);
        filMaturities = await lendingMarketController.getMaturities(hexWFIL);
        ethMaturities = await lendingMarketController.getMaturities(hexETH);
        filOrderBookIds = await lendingMarketController.getOrderBookIds(
          hexWFIL,
        );
        ethOrderBookIds = await lendingMarketController.getOrderBookIds(hexETH);
      });

      it('Deposit ETH ', async () => {
        await tokenVault.connect(alice).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmount);
      });

      it('Fill an order on the FIL market', async () => {
        await wFILToken
          .connect(bob)
          .approve(tokenVault.address, initialFILBalance);

        await lendingMarketController
          .connect(bob)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmountInFIL,
            '9600',
          );

        const { blockHash } = await lendingMarketController
          .connect(alice)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmountInFIL,
            '0',
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmountInFIL,
          '9600',
          filMaturities[0].sub(timestamp),
        );

        const [aliceFV, bobFV] = await Promise.all(
          [alice, bob].map(({ address }) =>
            lendingMarketController
              .getPosition(hexWFIL, filMaturities[0], address)
              .then(({ futureValue }) => futureValue),
          ),
        );

        expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
        expect(bobFV.sub(orderAmountInFIL.mul(5).div(2))).lte(1);

        const { activeOrderIds, inActiveOrderIds } =
          await filLendingMarket.getLendOrderIds(
            filOrderBookIds[0],
            bob.address,
          );

        expect(activeOrderIds.length).to.equal(0);
        expect(inActiveOrderIds.length).to.equal(1);

        const bobUsedCurrencies = await tokenVault.getUsedCurrencies(
          bob.address,
        );
        expect(bobUsedCurrencies).to.include(hexWFIL);
        expect(bobUsedCurrencies.length).to.equal(1);
      });

      it('Fill an order on the ETH market', async () => {
        const orderAmount = orderAmountInETH.div(2);

        await lendingMarketController
          .connect(bob)
          .depositAndExecuteOrder(
            hexETH,
            ethMaturities[0],
            Side.LEND,
            orderAmount,
            '9600',
            { value: orderAmount },
          );

        const { blockHash } = await lendingMarketController
          .connect(alice)
          .executeOrder(
            hexETH,
            ethMaturities[0],
            Side.BORROW,
            orderAmount,
            '0',
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmount,
          '9600',
          ethMaturities[0].sub(timestamp),
        );

        const [aliceFV, bobFV] = await Promise.all(
          [alice, bob].map(({ address }) =>
            lendingMarketController
              .getPosition(hexETH, ethMaturities[0], address)
              .then(({ futureValue }) => futureValue),
          ),
        );

        expect(bobFV.sub(orderAmount.mul(5).div(2))).lte(1);
        expect(bobFV.add(aliceFV).add(fee)).to.lte(1);

        const { activeOrderIds, inActiveOrderIds } =
          await ethLendingMarket.getLendOrderIds(
            ethOrderBookIds[0],
            bob.address,
          );

        expect(activeOrderIds.length).to.equal(0);
        expect(inActiveOrderIds.length).to.equal(1);

        const bobUsedCurrencies = await tokenVault.getUsedCurrencies(
          bob.address,
        );
        expect(bobUsedCurrencies).to.include(hexETH);
        expect(bobUsedCurrencies).to.include(hexWFIL);
        expect(bobUsedCurrencies.length).to.equal(2);
      });

      it('Check collateral', async () => {
        const aliceFILDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexWFIL,
        );
        const bobFILDepositAmount = await tokenVault.getDepositAmount(
          bob.address,
          hexWFIL,
        );
        const aliceETHDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );
        const bobETHDepositAmount = await tokenVault.getDepositAmount(
          bob.address,
          hexETH,
        );
        const aliceETHCollateralAmount = await tokenVault.getCollateralAmount(
          alice.address,
          hexETH,
        );
        const bobETHCollateralAmount = await tokenVault.getCollateralAmount(
          bob.address,
          hexETH,
        );

        const filHaircut = await currencyController.getHaircut(hexWFIL);
        const ethHaircut = await currencyController.getHaircut(hexETH);

        expect(aliceFILDepositAmount).to.equal(orderAmountInFIL);
        expect(aliceETHDepositAmount).to.equal(
          depositAmount.add(orderAmountInETH.div(2)),
        );
        expect(aliceETHCollateralAmount).to.equal(aliceETHDepositAmount);
        expect(bobFILDepositAmount).to.equal('0');
        expect(bobETHDepositAmount).to.equal('0');
        expect(
          bobETHCollateralAmount.sub(
            orderAmountInETH
              .mul(filHaircut)
              .add(orderAmountInETH.div(2).mul(ethHaircut))
              .div('10000'),
          ),
        );
      });

      it('Unwind positions partially', async () => {
        const { futureValue: aliceFVBefore } =
          await lendingMarketController.getPosition(
            hexWFIL,
            filMaturities[0],
            alice.address,
          );

        await tokenVault.connect(dave).deposit(hexETH, depositAmount.mul(2), {
          value: depositAmount.mul(2),
        });

        await lendingMarketController
          .connect(dave)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmountInFIL.div(2),
            '9600',
          );

        await expect(
          lendingMarketController
            .connect(alice)
            .unwindPosition(hexWFIL, filMaturities[0]),
        ).to.emit(fundManagementLogic, 'OrderFilled');

        const { futureValue: aliceFVAfter } =
          await lendingMarketController.getPosition(
            hexWFIL,
            filMaturities[0],
            alice.address,
          );

        expect(aliceFVAfter.abs()).to.lte(aliceFVBefore.abs());
      });

      it('Cleanup funds', async () => {
        const currenciesBeforeCleanup =
          await lendingMarketController.getUsedCurrencies(alice.address);
        expect(currenciesBeforeCleanup.includes(hexETH)).to.equal(true);

        await lendingMarketController.cleanUpFunds(hexETH, alice.address);

        const currenciesAfterCleanup =
          await lendingMarketController.getUsedCurrencies(alice.address);
        expect(currenciesAfterCleanup.includes(hexETH)).to.equal(true);
      });
    });

    describe('Place a limit borrow order, Fill it, Check inactive orders', async () => {
      const depositAmount = initialETHBalance.div(5);
      const orderAmount = depositAmount
        .mul(3)
        .div(5)
        .mul(BigNumber.from(10).pow(18))
        .div(wFilToETHRate);

      before(async () => {
        [alice, bob] = await getUsers(2);
        filMaturities = await lendingMarketController.getMaturities(hexWFIL);
      });

      it('Deposit ETH', async () => {
        await tokenVault.connect(alice).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmount);
      });

      it('Place a limit borrow order on the FIL market', async () => {
        await lendingMarketController
          .connect(alice)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmount,
            '9600',
          );

        // Check that the order is active
        const { activeOrderIds } = await filLendingMarket.getBorrowOrderIds(
          filOrderBookIds[0],
          alice.address,
        );

        expect(activeOrderIds.length).to.equal(1);
      });

      it('Fill the order with market order', async () => {
        await tokenVault.connect(bob).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        await wFILToken
          .connect(bob)
          .approve(tokenVault.address, initialFILBalance);

        await lendingMarketController
          .connect(bob)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount,
            '0',
          );

        // Check that alice has a borrow position
        const { futureValue: aliceFV } =
          await lendingMarketController.getPosition(
            hexWFIL,
            filMaturities[0],
            alice.address,
          );

        expect(aliceFV).to.be.lt(0);
      });

      it('Check active and inactive borrow orders', async () => {
        const { activeOrderIds, inActiveOrderIds } =
          await filLendingMarket.getBorrowOrderIds(
            filOrderBookIds[0],
            alice.address,
          );

        // The order should be filled, so no active orders remain
        expect(activeOrderIds.length).to.equal(0);
        // The order should be inactive after being filled
        expect(inActiveOrderIds.length).to.equal(1);
      });

      it('Check that FIL is in usedCurrencies', async () => {
        const aliceUsedCurrencies = await tokenVault.getUsedCurrencies(
          alice.address,
        );

        // Alice should have both ETH (deposited) and FIL (borrowed) in usedCurrencies
        expect(aliceUsedCurrencies).to.include(hexETH);
        expect(aliceUsedCurrencies).to.include(hexWFIL);
        expect(aliceUsedCurrencies.length).to.equal(2);
      });

      it('Cleanup funds and check inactive orders are removed', async () => {
        // Clean up funds for FIL
        await lendingMarketController.cleanUpFunds(hexWFIL, alice.address);

        // Check that inactive orders are cleaned up
        const { activeOrderIds, inActiveOrderIds } =
          await filLendingMarket.getBorrowOrderIds(
            filOrderBookIds[0],
            alice.address,
          );

        expect(activeOrderIds.length).to.equal(0);
        expect(inActiveOrderIds.length).to.equal(0);

        // Check that usedCurrencies still includes FIL (due to borrow position)
        const aliceUsedCurrencies = await tokenVault.getUsedCurrencies(
          alice.address,
        );

        expect(aliceUsedCurrencies).to.include(hexETH);
        expect(aliceUsedCurrencies).to.include(hexWFIL);
        expect(aliceUsedCurrencies.length).to.equal(2);
      });
    });

    describe('Fill multiple orders on different order sides in multiple markets', async () => {
      const depositAmount = initialETHBalance.div(5);
      const orderAmount = depositAmount.mul(3).div(5);
      const orderAmount2 = orderAmount.mul(4).div(5);

      before(async () => {
        [alice, bob, carol] = await getUsers(3);
        ethMaturities = await lendingMarketController.getMaturities(hexETH);
      });

      it('Deposit ETH ', async () => {
        await tokenVault.connect(alice).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmount);
      });

      it('Fill an order on the ETH market(1)', async () => {
        await lendingMarketController
          .connect(bob)
          .depositAndExecuteOrder(
            hexETH,
            ethMaturities[0],
            Side.LEND,
            orderAmount,
            '9600',
            { value: orderAmount },
          );

        const { blockHash } = await lendingMarketController
          .connect(alice)
          .executeOrder(
            hexETH,
            ethMaturities[0],
            Side.BORROW,
            orderAmount,
            '0',
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmount,
          '9600',
          ethMaturities[0].sub(timestamp),
        );

        const [aliceFV, bobFV] = await Promise.all(
          [alice, bob].map(({ address }) =>
            lendingMarketController
              .getPosition(hexETH, ethMaturities[0], address)
              .then(({ futureValue }) => futureValue),
          ),
        );

        expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
        expect(bobFV.sub(orderAmount.mul(5).div(2))).lte(1);
      });

      it('Fill an order on the ETH market(2)', async () => {
        expect(await tokenVault['getCoverage(address)'](bob.address)).to.equal(
          '0',
        );

        await lendingMarketController
          .connect(bob)
          .executeOrder(
            hexETH,
            ethMaturities[1],
            Side.BORROW,
            orderAmount2,
            '9600',
          );

        expect(await tokenVault['getCoverage(address)'](bob.address)).to.equal(
          '8000',
        );

        const bobFundsBefore = await lendingMarketController.calculateFunds(
          hexETH,
          bob.address,
          LIQUIDATION_THRESHOLD_RATE,
        );

        expect(bobFundsBefore.workingLendOrdersAmount).to.equal(0);
        expect(bobFundsBefore.claimableAmount).to.equal(orderAmount);
        expect(bobFundsBefore.collateralAmount).to.equal(orderAmount);
        expect(bobFundsBefore.workingBorrowOrdersAmount).to.equal(orderAmount2);
        expect(bobFundsBefore.debtAmount).to.equal(0);
        expect(bobFundsBefore.borrowedAmount).to.equal(0);

        const { blockHash } = await lendingMarketController
          .connect(alice)
          .depositAndExecuteOrder(
            hexETH,
            ethMaturities[1],
            Side.LEND,
            orderAmount2,
            '9600',
            { value: orderAmount2 },
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmount2,
          '9600',
          ethMaturities[1].sub(timestamp),
        );

        const [aliceFV, bobFV] = await Promise.all(
          [alice, bob].map(({ address }) =>
            lendingMarketController
              .getPosition(hexETH, ethMaturities[1], address)
              .then(({ futureValue }) => futureValue),
          ),
        );

        expect(aliceFV.add(bobFV).add(fee)).to.lte(1);
        expect(bobFV.sub(orderAmount2)).lte(1);

        const bobFundsAfter = await lendingMarketController.calculateFunds(
          hexETH,
          bob.address,
          LIQUIDATION_THRESHOLD_RATE,
        );

        expect(bobFundsAfter.workingLendOrdersAmount).to.equal(0);
        expect(bobFundsAfter.claimableAmount).to.equal(orderAmount);
        expect(bobFundsAfter.collateralAmount).to.equal(orderAmount);
        expect(bobFundsAfter.workingBorrowOrdersAmount).to.equal(0);
        expect(bobFundsAfter.debtAmount).to.equal(orderAmount2);
        expect(bobFundsAfter.borrowedAmount).to.equal(orderAmount2);

        const bobCoverage = orderAmount2
          .mul(PCT_DIGIT)
          .div(calculateFutureValue(orderAmount2, '8000').add(orderAmount2));

        expect(await tokenVault['getCoverage(address)'](bob.address)).to.equal(
          bobCoverage,
        );
      });
    });

    describe('Fill orders, Trigger circuit breakers by one order', async () => {
      const depositAmount = initialETHBalance.div(5);
      const orderAmount = depositAmount
        .mul(3)
        .div(5)
        .mul(BigNumber.from(10).pow(18))
        .div(wFilToETHRate);

      before(async () => {
        [alice, bob, carol, dave] = await getUsers(4);
        filMaturities = await lendingMarketController.getMaturities(hexWFIL);
      });

      after(async () => {
        const { activeOrders } = await lendingMarketReader[
          'getOrders(bytes32,address)'
        ](hexWFIL, alice.address);

        for (const order of activeOrders) {
          await lendingMarketController
            .connect(alice)
            .cancelOrder(hexWFIL, order.maturity, order.orderId);
        }
      });

      it('Fill an order to determine the market unit price', async () => {
        await wFILToken
          .connect(dave)
          .approve(tokenVault.address, orderAmount.mul(5).div(2));
        await tokenVault.connect(carol).deposit(hexETH, depositAmount.mul(5), {
          value: depositAmount.mul(5),
        });

        await lendingMarketController
          .connect(carol)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmount.div(2),
            '9600',
          );

        await lendingMarketController
          .connect(dave)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount.div(2),
            '9600',
          );

        const { marketUnitPrice } =
          await lendingMarketReader.getOrderBookDetail(
            hexWFIL,
            filMaturities[0],
          );

        expect(marketUnitPrice).to.equal('9600');
      });

      it('Deposit ETH ', async () => {
        await tokenVault.connect(bob).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        const bobDepositAmount = await tokenVault.getDepositAmount(
          bob.address,
          hexETH,
        );

        expect(bobDepositAmount).to.equal(depositAmount);
      });

      it('Fill orders on the FIL market', async () => {
        await wFILToken.connect(alice).approve(tokenVault.address, orderAmount);

        await lendingMarketController
          .connect(alice)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount.div(2),
            '9600',
          );

        await lendingMarketController
          .connect(alice)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount.div(2),
            '9119',
          );

        const { blockHash } = await lendingMarketController
          .connect(bob)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmount,
            '0',
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmount.div(2),
          '9600',
          filMaturities[0].sub(timestamp),
        );

        const { futureValue: bobFV } =
          await lendingMarketController.getPosition(
            hexWFIL,
            filMaturities[0],
            bob.address,
          );

        calculateFutureValue(orderAmount.div(2), 8000);

        expect(
          bobFV
            .abs()
            .add(fee)
            .sub(calculateFutureValue(orderAmount.div(2), '9000')),
        ).lte(1);
      });
    });

    describe('Fill orders, Trigger circuit breakers by multiple orders', async () => {
      const depositAmount = initialETHBalance.div(2);
      const orderAmount = depositAmount
        .mul(3)
        .div(5)
        .mul(BigNumber.from(10).pow(18))
        .div(wFilToETHRate);

      before(async () => {
        [alice, bob, carol, dave] = await getUsers(4);
        filMaturities = await lendingMarketController.getMaturities(hexWFIL);
      });

      it('Deposit ETH ', async () => {
        await tokenVault
          .connect(owner)
          .deposit(hexETH, initialETHBalance.div(3), {
            value: initialETHBalance.div(3),
          });

        for (const user of [bob, carol, dave]) {
          await tokenVault.connect(user).deposit(hexETH, depositAmount, {
            value: depositAmount,
          });
        }
      });

      it('Fill an order to determine the market unit price', async () => {
        await wFILToken
          .connect(owner)
          .approve(tokenVault.address, initialFILBalance);

        await lendingMarketController
          .connect(owner)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            '100000000000',
            '9600',
          );

        await lendingMarketController
          .connect(owner)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            '100000000000',
            '9600',
          );
      });

      it('Fill orders on the FIL market', async () => {
        await wFILToken.connect(alice).approve(tokenVault.address, orderAmount);

        await lendingMarketController
          .connect(alice)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount.div(2),
            '9119',
          );

        await lendingMarketController
          .connect(alice)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount.div(2),
            '9120',
          );

        await ethers.provider.send('evm_setAutomine', [false]);

        await lendingMarketController
          .connect(bob)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmount.div(2),
            '0',
          );

        const tx = await lendingMarketController
          .connect(carol)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmount.div(2),
            '0',
          );

        await ethers.provider.send('evm_mine', []);

        await expect(tx)
          .to.emit(orderActionLogic, 'OrderExecuted')
          .withArgs(
            carol.address,
            Side.BORROW,
            hexWFIL,
            filMaturities[0],
            orderAmount.div(2),
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            0,
            true,
          );

        await ethers.provider.send('evm_setAutomine', [true]);

        await expect(
          lendingMarketController
            .connect(dave)
            .executeOrder(
              hexWFIL,
              filMaturities[0],
              Side.BORROW,
              orderAmount.div(3),
              '0',
            ),
        ).to.emit(fundManagementLogic, 'OrderFilled');
      });
    });

    describe('Unwind lending position used as collateral', async () => {
      const depositAmount = initialETHBalance.div(5);
      const orderAmount = depositAmount
        .mul(3)
        .div(5)
        .mul(BigNumber.from(10).pow(18))
        .div(wFilToETHRate);

      before(async () => {
        [alice, bob, carol] = await getUsers(3);
        filMaturities = await lendingMarketController.getMaturities(hexWFIL);
      });

      after(async () => {
        const { activeOrders } = await lendingMarketReader[
          'getOrders(bytes32,address)'
        ](hexWFIL, carol.address);

        for (const order of activeOrders) {
          await lendingMarketController
            .connect(carol)
            .cancelOrder(hexWFIL, order.maturity, order.orderId);
        }
      });

      it('Deposit ETH ', async () => {
        await tokenVault.connect(alice).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmount);
      });

      it('Fill an order on the FIL market(1)', async () => {
        await wFILToken.connect(bob).approve(tokenVault.address, orderAmount);

        await lendingMarketController
          .connect(bob)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount,
            '9600',
          );

        const { blockHash } = await lendingMarketController
          .connect(alice)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmount,
            '0',
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmount,
          '9600',
          filMaturities[0].sub(timestamp),
        );

        const [aliceFV, bobFV] = await Promise.all(
          [alice, bob].map(({ address }) =>
            lendingMarketController
              .getPosition(hexWFIL, filMaturities[0], address)
              .then(({ futureValue }) => futureValue),
          ),
        );

        expect(bobFV.sub(orderAmount.mul(10).div(8))).lte(1);
        expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
      });

      it('Fill an order on the FIL market(2)', async () => {
        await wFILToken.connect(alice).approve(tokenVault.address, orderAmount);

        await lendingMarketController
          .connect(bob)
          .executeOrder(
            hexWFIL,
            filMaturities[1],
            Side.BORROW,
            orderAmount.div(2),
            '9600',
          );

        const { blockHash } = await lendingMarketController
          .connect(alice)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[1],
            Side.LEND,
            orderAmount.div(2),
            '9600',
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmount.div(2),
          '9600',
          filMaturities[1].sub(timestamp),
        );

        const [aliceFV, bobFV] = await Promise.all(
          [alice, bob].map(({ address }) =>
            lendingMarketController
              .getPosition(hexWFIL, filMaturities[1], address)
              .then(({ futureValue }) => futureValue),
          ),
        );

        expect(bobFV.sub(orderAmount.mul(10).div(16))).lte(1);
        expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
      });

      it('Fail to unwind positions due to insufficient collateral', async () => {
        await wFILToken.connect(carol).approve(tokenVault.address, orderAmount);

        await lendingMarketController
          .connect(carol)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount,
            '9600',
          );

        await expect(
          lendingMarketController
            .connect(bob)
            .unwindPosition(hexWFIL, filMaturities[0]),
        ).to.be.revertedWith('NotEnoughCollateral');
      });
    });

    describe('Unwind the ETH borrowing order with a cap', async () => {
      const orderAmount = initialETHBalance.div(5);
      const depositAmount = orderAmount.mul(3).div(2);

      before(async () => {
        [alice, bob, carol] = await getUsers(3);
        ethMaturities = await lendingMarketController.getMaturities(hexETH);
      });

      it('Create orders', async () => {
        await tokenVault
          .connect(carol)
          .deposit(hexETH, initialETHBalance.div(3), {
            value: initialETHBalance.div(3),
          });

        await lendingMarketController
          .connect(carol)
          .executeOrder(hexETH, ethMaturities[0], Side.BORROW, '1000', '9800');

        await lendingMarketController
          .connect(carol)
          .executeOrder(hexETH, ethMaturities[0], Side.LEND, '1000', '9400');
      });

      it('Deposit ETH', async () => {
        await tokenVault.connect(alice).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmount);
      });

      it('Fill an order on the ETH market', async () => {
        await lendingMarketController
          .connect(bob)
          .depositAndExecuteOrder(
            hexETH,
            ethMaturities[0],
            Side.LEND,
            orderAmount,
            '9600',
            { value: orderAmount },
          );

        const { blockHash } = await lendingMarketController
          .connect(alice)
          .executeOrder(
            hexETH,
            ethMaturities[0],
            Side.BORROW,
            orderAmount,
            '9600',
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmount,
          '9600',
          ethMaturities[0].sub(timestamp),
        );

        const [aliceFV, bobFV] = await Promise.all(
          [alice, bob].map(({ address }) =>
            lendingMarketController
              .getPosition(hexETH, ethMaturities[0], address)
              .then(({ futureValue }) => futureValue),
          ),
        );

        expect(bobFV.sub(orderAmount.mul(10).div(8))).lte(1);
        expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
      });

      it('Check collateral', async () => {
        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );
        const bobDepositAmount = await tokenVault.getDepositAmount(
          bob.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmount.add(orderAmount));
        expect(bobDepositAmount).to.equal('0');
      });

      it('Unwind half of the positions', async () => {
        const { futureValue: aliceFVBefore } =
          await lendingMarketController.getPosition(
            hexETH,
            ethMaturities[0],
            alice.address,
          );

        await lendingMarketController
          .connect(carol)
          .depositAndExecuteOrder(
            hexETH,
            ethMaturities[0],
            Side.BORROW,
            orderAmount.mul(2),
            '9600',
            { value: orderAmount.mul(2) },
          );

        await expect(
          lendingMarketController
            .connect(alice)
            .unwindPositionWithCap(
              hexETH,
              ethMaturities[0],
              aliceFVBefore.div(2).abs(),
            ),
        ).to.emit(fundManagementLogic, 'OrderFilled');

        const { futureValue: aliceFVAfter } =
          await lendingMarketController.getPosition(
            hexETH,
            ethMaturities[0],
            alice.address,
          );

        expect(aliceFVAfter.sub(aliceFVBefore.div(2)).abs()).to.lte(1);
      });

      it('Cleanup funds', async () => {
        const currenciesBeforeCleanup =
          await lendingMarketController.getUsedCurrencies(alice.address);
        expect(currenciesBeforeCleanup.includes(hexETH)).to.equal(true);

        await lendingMarketController.cleanUpFunds(hexETH, alice.address);

        const currenciesAfterCleanup =
          await lendingMarketController.getUsedCurrencies(alice.address);
        expect(currenciesAfterCleanup.includes(hexETH)).to.equal(true);
      });

      after(async () => {
        const { activeOrders } = await lendingMarketReader[
          'getOrders(bytes32,address)'
        ](hexETH, carol.address);

        for (const order of activeOrders) {
          await lendingMarketController
            .connect(carol)
            .cancelOrder(hexETH, order.maturity, order.orderId);
        }
      });
    });

    describe('Fill orders without prior approval', async () => {
      const depositAmount = initialETHBalance.div(5);
      const orderAmount = depositAmount
        .mul(3)
        .div(5)
        .mul(BigNumber.from(10).pow(18))
        .div(wFilToETHRate);

      before(async () => {
        [alice, bob] = await getUsers(2);
        filMaturities = await lendingMarketController.getMaturities(hexWFIL);
      });

      it('Deposit ETH ', async () => {
        await tokenVault.connect(alice).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmount);
      });

      it('Fill an order without prior approval', async () => {
        const deadline =
          (await ethers.provider.getBlock('latest')).timestamp + 4200;
        const { chainId } = await ethers.provider.getNetwork();

        const sig = await getPermitSignature(
          chainId,
          wFILToken,
          bob,
          tokenVault,
          orderAmount,
          deadline,
        );

        await lendingMarketController
          .connect(bob)
          .depositWithPermitAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount,
            '9600',
            deadline,
            sig.v,
            sig.r,
            sig.s,
          );

        const { blockHash } = await lendingMarketController
          .connect(alice)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmount,
            '0',
          );

        const { timestamp } = await ethers.provider.getBlock(blockHash);
        const fee = calculateOrderFee(
          orderAmount,
          '9600',
          filMaturities[0].sub(timestamp),
        );

        const [aliceFV, bobFV] = await Promise.all(
          [alice, bob].map(({ address }) =>
            lendingMarketController
              .getPosition(hexWFIL, filMaturities[0], address)
              .then(({ futureValue }) => futureValue),
          ),
        );

        expect(bobFV.sub(orderAmount.mul(10).div(8))).lte(1);
        expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
      });
    });

    describe('Fail to execute order due to not enough deposit', async () => {
      const depositAmount = initialETHBalance.div(5);
      const orderAmount = depositAmount
        .mul(3)
        .div(5)
        .mul(BigNumber.from(10).pow(18))
        .div(wFilToETHRate);

      before(async () => {
        [alice, bob] = await getUsers(2);
        filMaturities = await lendingMarketController.getMaturities(hexWFIL);
      });

      after(async () => {
        for (const user of [alice, bob]) {
          const { activeOrders } = await lendingMarketReader[
            'getOrders(bytes32,address)'
          ](hexWFIL, user.address);

          for (const order of activeOrders) {
            await lendingMarketController
              .connect(user)
              .cancelOrder(hexWFIL, order.maturity, order.orderId);
          }
        }
      });

      it('Fail to execute order due to no deposit in the selected currency', async () => {
        await expect(
          lendingMarketController
            .connect(alice)
            .executeOrder(
              hexWFIL,
              filMaturities[0],
              Side.LEND,
              orderAmount,
              '9600',
            ),
        ).revertedWith('NotEnoughDeposit');
      });

      it('Deposit ETH ', async () => {
        await tokenVault.connect(alice).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });

        await tokenVault.connect(bob).deposit(hexETH, depositAmount, {
          value: depositAmount,
        });
      });

      it('Fail to execute order due to double spend', async () => {
        await wFILToken.connect(alice).approve(tokenVault.address, orderAmount);

        await lendingMarketController
          .connect(alice)
          .depositAndExecuteOrder(
            hexWFIL,
            filMaturities[0],
            Side.LEND,
            orderAmount,
            '9000',
          );

        await lendingMarketController
          .connect(bob)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmount,
            '9600',
          );

        await expect(
          lendingMarketController
            .connect(alice)
            .executeOrder(
              hexWFIL,
              filMaturities[0],
              Side.LEND,
              orderAmount,
              '9600',
            ),
        ).revertedWith('NotEnoughDeposit');
      });
    });
  });

  describe('Limit orders', async () => {
    const collateralAmount = initialETHBalance.div(5);
    let signer1: SignerWithAddress;
    let signer2: SignerWithAddress;
    let orderIds: number[];
    let orderMaker: SignerWithAddress;

    const inputs = [
      {
        label: 'borrowing',
        side1: Side.BORROW,
        side2: Side.LEND,
        signer1: 'bob',
        signer2: 'alice',
      },
      {
        label: 'lending',
        side1: Side.LEND,
        side2: Side.BORROW,
        signer1: 'alice',
        signer2: 'bob',
      },
    ];

    before(async () => {
      filMaturities = await lendingMarketController.getMaturities(hexWFIL);
    });

    afterEach(async () => {
      for (const orderId of orderIds || []) {
        await lendingMarketController
          .connect(orderMaker)
          .cancelOrder(hexWFIL, filMaturities[1], orderId);
      }

      orderIds = [];
    });

    for (const input of inputs) {
      describe(`Fill a ${input.label} order with the same amount`, async () => {
        let fee: BigNumber;

        it(`Create users`, async () => {
          [alice, bob] = await getUsers(2);

          await tokenVault.connect(bob).deposit(hexETH, collateralAmount, {
            value: collateralAmount,
          });
        });

        it(`Fill an order`, async () => {
          signer1 = input.signer1 === 'bob' ? bob : alice;
          signer2 = input.signer2 === 'bob' ? bob : alice;

          await wFILToken
            .connect(alice)
            .approve(tokenVault.address, collateralAmount);
          await tokenVault.connect(alice).deposit(hexWFIL, collateralAmount);

          await expect(
            lendingMarketController
              .connect(signer1)
              .executeOrder(
                hexWFIL,
                filMaturities[1],
                input.side1,
                collateralAmount,
                '9301',
              ),
          ).to.not.emit(fundManagementLogic, 'OrderFilled');

          const tx = await lendingMarketController
            .connect(signer2)
            .executeOrder(
              hexWFIL,
              filMaturities[1],
              input.side2,
              collateralAmount,
              '9301',
            );

          await expect(tx).to.emit(fundManagementLogic, 'OrderFilled');

          const { timestamp } = await ethers.provider.getBlock(tx.blockHash);
          fee = calculateOrderFee(
            collateralAmount,
            '9301',
            filMaturities[1].sub(timestamp),
          );
        });

        it(`Check orders`, async () => {
          const [aliceFV, bobFV] = await Promise.all(
            [alice, bob].map(({ address }) =>
              lendingMarketController
                .getPosition(hexWFIL, filMaturities[1], address)
                .then(({ futureValue }) => futureValue),
            ),
          );
          const { activeOrderIds: borrowOrderIds } =
            await filLendingMarket.getBorrowOrderIds(
              filOrderBookIds[1],
              bob.address,
            );
          const { activeOrderIds: lendOrderIds } =
            await filLendingMarket.getLendOrderIds(
              filOrderBookIds[1],
              alice.address,
            );

          expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
          expect(borrowOrderIds.length).to.equal(0);
          expect(lendOrderIds.length).to.equal(0);
        });
      });

      describe(`Fill a ${input.label} order with less amount`, async () => {
        let fee: BigNumber;

        it(`Create users`, async () => {
          [alice, bob] = await getUsers(2);

          await tokenVault.connect(bob).deposit(hexETH, collateralAmount, {
            value: collateralAmount,
          });
        });

        it(`Fill an order`, async () => {
          signer1 = input.signer1 === 'bob' ? bob : alice;
          signer2 = input.signer2 === 'bob' ? bob : alice;

          await wFILToken
            .connect(alice)
            .approve(tokenVault.address, collateralAmount);
          await tokenVault.connect(alice).deposit(hexWFIL, collateralAmount);

          await expect(
            lendingMarketController
              .connect(signer1)
              .executeOrder(
                hexWFIL,
                filMaturities[1],
                input.side1,
                collateralAmount,
                '9302',
              ),
          ).to.not.emit(fundManagementLogic, 'OrderFilled');

          const tx = lendingMarketController
            .connect(signer2)
            .executeOrder(
              hexWFIL,
              filMaturities[1],
              input.side2,
              collateralAmount.div(2),
              '9302',
            );

          await expect(tx).to.emit(fundManagementLogic, 'OrderFilled');

          const { timestamp } = await ethers.provider.getBlock(tx.blockHash);
          fee = calculateOrderFee(
            collateralAmount.div(2),
            '9302',
            filMaturities[1].sub(timestamp),
          );
        });

        it(`Check orders`, async () => {
          const [aliceFV, bobFV] = await Promise.all(
            [alice, bob].map(({ address }) =>
              lendingMarketController
                .getPosition(hexWFIL, filMaturities[1], address)
                .then(({ futureValue }) => futureValue),
            ),
          );

          if (input.label === 'lending') {
            ({ activeOrderIds: orderIds } =
              await filLendingMarket.getLendOrderIds(
                filOrderBookIds[1],
                alice.address,
              ));
            orderMaker = alice;
          } else {
            ({ activeOrderIds: orderIds } =
              await filLendingMarket.getBorrowOrderIds(
                filOrderBookIds[1],
                bob.address,
              ));
            orderMaker = bob;
          }

          expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
          expect(orderIds.length).to.equal(1);
        });
      });

      describe(`Fill a ${input.label} order with greater amount`, async () => {
        let fee: BigNumber;

        it(`Create users`, async () => {
          [alice, bob] = await getUsers(2);

          await tokenVault.connect(bob).deposit(hexETH, collateralAmount, {
            value: collateralAmount,
          });
        });

        it(`Fill an order`, async () => {
          signer1 = input.signer1 === 'bob' ? bob : alice;
          signer2 = input.signer2 === 'bob' ? bob : alice;

          await wFILToken
            .connect(alice)
            .approve(tokenVault.address, collateralAmount.mul(3));
          await tokenVault
            .connect(alice)
            .deposit(hexWFIL, collateralAmount.mul(3));

          await expect(
            lendingMarketController
              .connect(signer1)
              .executeOrder(
                hexWFIL,
                filMaturities[1],
                input.side1,
                collateralAmount.div(2),
                '9303',
              ),
          ).to.not.emit(fundManagementLogic, 'OrderFilled');
          await expect(
            lendingMarketController
              .connect(signer1)
              .executeOrder(
                hexWFIL,
                filMaturities[1],
                input.side1,
                collateralAmount.div(2),
                '9303',
              ),
          ).to.not.emit(fundManagementLogic, 'OrderFilled');

          const tx = await lendingMarketController
            .connect(signer2)
            .executeOrder(
              hexWFIL,
              filMaturities[1],
              input.side2,
              collateralAmount.mul(2),
              '9303',
            );

          await expect(tx).to.emit(fundManagementLogic, 'OrderFilled');

          const { timestamp } = await ethers.provider.getBlock(tx.blockHash);
          fee = calculateOrderFee(
            collateralAmount,
            '9303',
            filMaturities[1].sub(timestamp),
          );
        });

        it(`Check orders`, async () => {
          const [aliceFV, bobFV] = await Promise.all(
            [alice, bob].map(({ address }) =>
              lendingMarketController
                .getPosition(hexWFIL, filMaturities[1], address)
                .then(({ futureValue }) => futureValue),
            ),
          );

          if (input.label === 'borrowing') {
            ({ activeOrderIds: orderIds } =
              await filLendingMarket.getLendOrderIds(
                filOrderBookIds[1],
                alice.address,
              ));
            orderMaker = alice;
          } else {
            ({ activeOrderIds: orderIds } =
              await filLendingMarket.getBorrowOrderIds(
                filOrderBookIds[1],
                bob.address,
              ));
            orderMaker = bob;
          }

          expect(bobFV.add(aliceFV).add(fee)).to.lte(1);
          expect(orderIds.length).to.equal(1);
        });
      });
    }
  });

  describe('Order Cancellation', async () => {
    describe('Place a borrowing order, Cancel orders', async () => {
      const depositAmountInETH = initialETHBalance.div(5);
      const orderAmountInETH = depositAmountInETH.mul(4).div(5);
      const orderAmountInFIL = orderAmountInETH
        .mul(BigNumber.from(10).pow(18))
        .div(wFilToETHRate);

      before(async () => {
        [alice, bob, carol] = await getUsers(3);
        filMaturities = await lendingMarketController.getMaturities(hexWFIL);
      });

      it('Deposit ETH', async () => {
        await tokenVault.connect(alice).deposit(hexETH, depositAmountInETH, {
          value: depositAmountInETH,
        });

        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(depositAmountInETH);
      });

      it('Place a borrowing order on the FIL market', async () => {
        await lendingMarketController
          .connect(alice)
          .executeOrder(
            hexWFIL,
            filMaturities[0],
            Side.BORROW,
            orderAmountInFIL,
            '9600',
          );

        const { futureValue: aliceFV } =
          await lendingMarketController.getPosition(
            hexWFIL,
            filMaturities[0],
            alice.address,
          );
        const unusedCollateral =
          await tokenVault.getTotalUnusedCollateralAmount(alice.address);
        const unusedCollateralInETH = await currencyController[
          'convertFromBaseCurrency(bytes32,uint256)'
        ](hexETH, unusedCollateral);
        const coverage = await tokenVault['getCoverage(address)'](
          alice.address,
        );

        expect(
          unusedCollateralInETH.sub(depositAmountInETH.sub(orderAmountInETH)),
        ).lte(1);
        expect(aliceFV).to.equal('0');
        expect(coverage.sub('8000').abs()).lte(1);
      });

      it('Cancel an order', async () => {
        const {
          activeOrderIds: [orderId],
        } = await filLendingMarket.getBorrowOrderIds(
          filOrderBookIds[0],
          alice.address,
        );

        await lendingMarketController
          .connect(alice)
          .cancelOrder(hexWFIL, filMaturities[0], orderId);

        const unusedCollateral =
          await tokenVault.getTotalUnusedCollateralAmount(alice.address);
        const unusedCollateralInETH = await currencyController[
          'convertFromBaseCurrency(bytes32,uint256)'
        ](hexETH, unusedCollateral);
        const coverage = await tokenVault['getCoverage(address)'](
          alice.address,
        );

        expect(unusedCollateralInETH).to.equal(depositAmountInETH);
        expect(coverage).to.equal('0');
      });
    });

    describe('Place a lending order by a user who has a deposit, Cancel orders', async () => {
      const depositAmountInETH = initialETHBalance.div(5);
      const orderAmountInETH = depositAmountInETH.mul(4).div(5);
      const orderAmountInFIL = orderAmountInETH
        .mul(BigNumber.from(10).pow(18))
        .div(wFilToETHRate);

      before(async () => {
        [alice, bob, carol] = await getUsers(3);
        filMaturities = await lendingMarketController.getMaturities(hexWFIL);
      });

      it('Deposit ETH', async () => {
        await tokenVault.connect(alice).deposit(hexETH, orderAmountInETH, {
          value: orderAmountInETH,
        });

        const aliceDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        expect(aliceDepositAmount).to.equal(orderAmountInETH);
      });

      it('Place a lending order on the FIL market', async () => {
        await wFILToken
          .connect(alice)
          .approve(tokenVault.address, orderAmountInFIL);

        const totalCollateralAmountBefore =
          await tokenVault.getTotalCollateralAmount(alice.address, false);
        const depositAmountBefore = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );

        await expect(
          lendingMarketController
            .connect(alice)
            .depositAndExecuteOrder(
              hexWFIL,
              filMaturities[0],
              Side.LEND,
              orderAmountInFIL,
              '9600',
            ),
        ).to.not.emit(fundManagementLogic, 'OrderFilled');

        const totalCollateralAmountAfter =
          await tokenVault.getTotalCollateralAmount(alice.address, false);
        const depositAmountAfter = await tokenVault.getDepositAmount(
          alice.address,
          hexETH,
        );
        const { futureValue: aliceFV } =
          await lendingMarketController.getPosition(
            hexWFIL,
            filMaturities[0],
            alice.address,
          );
        const unusedCollateral =
          await tokenVault.getTotalUnusedCollateralAmount(alice.address);
        const coverage = await tokenVault['getCoverage(address)'](
          alice.address,
        );

        expect(totalCollateralAmountBefore).to.equal(
          totalCollateralAmountAfter,
        );
        expect(depositAmountBefore).to.equal(depositAmountAfter);
        expect(unusedCollateral).to.equal(totalCollateralAmountBefore);
        expect(aliceFV).to.equal('0');
        expect(coverage).to.equal('0');
      });

      it('Cancel an order', async () => {
        const {
          activeOrderIds: [orderId],
        } = await filLendingMarket.getLendOrderIds(
          filOrderBookIds[0],
          alice.address,
        );

        await lendingMarketController
          .connect(alice)
          .cancelOrder(hexWFIL, filMaturities[0], orderId);

        const filDepositAmount = await tokenVault.getDepositAmount(
          alice.address,
          hexWFIL,
        );
        const coverage = await tokenVault['getCoverage(address)'](
          alice.address,
        );

        expect(filDepositAmount).to.equal(orderAmountInFIL);
        expect(coverage).to.equal('0');
      });
    });
  });
});
